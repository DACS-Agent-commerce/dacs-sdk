/**
 * RFC 005 spike. Executable contract for the signer-isolation boundary.
 *
 * The prototype lives entirely in this file. It does not import production
 * signer code and it is not a drop-in replacement for DemosAdapter.sign.
 *
 * Proves, for embedded, HSM, KMS, and MPC backends:
 * - chain-id pinning
 * - per-tx spend-limit enforcement on the amount inside the hashed body
 * - the demos-tx:v1:<chain id>:<hash> preimage, and no other domain
 * - rejection of bare-hash signing
 */
import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";

import { describe, expect, it } from "vitest";

const DEMOS_TX_DOMAIN = "demos-tx:v1:";
const CHAIN_ID = /^[0-9a-z][0-9a-z._-]{0,127}$/;
const ASSET = /^[A-Z][A-Z0-9]{0,15}$/;
const PAYEE = /^0x[0-9a-f]{64}$/;
const HASH_64 = /^[0-9a-f]{64}$/;
const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

const CHAIN_A = "a".repeat(64);
const CHAIN_B = "b".repeat(64);
const PAYEE_A = `0x${"c".repeat(64)}`;
const ASSET_A = "DEM";
const CEILING = 1_000_000n;
const FIRST_NONCE = 4;

type IsolationCode =
  | "request_invalid"
  | "chain_id_invalid"
  | "chain_pin"
  | "body_binding"
  | "spend_limit"
  | "asset_unpinned"
  | "nonce_replay"
  | "nonce_binding"
  | "bare_hash_refused"
  | "domain_prefix_refused"
  | "mpc_share_refused"
  | "signer_busy";

class SignerIsolationError extends Error {
  readonly code: IsolationCode;

  constructor(code: IsolationCode, message: string) {
    super(message);
    this.name = "SignerIsolationError";
    this.code = code;
  }
}

type AdapterKind = "embedded" | "hsm" | "kms" | "mpc";

interface SignerPolicy {
  chainId: string;
  asset: string;
  maximumAmount: bigint;
  nextNonce: number;
}

interface IsolatedTxRequest {
  chainId: string;
  nonce: number;
  asset: string;
  amount: bigint;
  payee: string;
  body: Uint8Array;
}

interface IsolatedSigner {
  readonly chainId: string;
  readonly publicKey: Uint8Array;
  signTransaction(request: IsolatedTxRequest): Promise<Uint8Array>;
}

interface Probe {
  calls: Uint8Array[];
  beforeSign?: (preimage: Uint8Array) => Promise<void> | void;
}

interface DomainBackend {
  readonly kind: AdapterKind;
  signDomainPreimage(preimage: Uint8Array): Promise<Uint8Array>;
}

interface MpcShare {
  readonly shareId: string;
  readonly publicKey: Uint8Array;
  accept(preimage: Uint8Array): Promise<Uint8Array>;
}

function assertChainId(chainId: string): void {
  if (!CHAIN_ID.test(chainId)) {
    throw new SignerIsolationError(
      "chain_id_invalid",
      "chain id must be one colon-free token",
    );
  }
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function canonicalBody(fields: {
  chainId: string;
  nonce: number;
  asset: string;
  amount: bigint;
  payee: string;
}): Uint8Array {
  const json = `{"amount":${JSON.stringify(fields.amount.toString())},"asset":${JSON.stringify(fields.asset)},"chainId":${JSON.stringify(fields.chainId)},"nonce":${JSON.stringify(fields.nonce)},"payee":${JSON.stringify(fields.payee)}}`;
  return Buffer.from(json, "utf8");
}

/** The only transaction preimage this contract signs. */
function demosTxPreimage(chainId: string, txHash: string): Uint8Array {
  assertChainId(chainId);
  if (!HASH_64.test(txHash)) {
    throw new SignerIsolationError(
      "domain_prefix_refused",
      "transaction hash must be 64 lowercase hex characters",
    );
  }
  return Buffer.from(`${DEMOS_TX_DOMAIN}${chainId}:${txHash}`, "utf8");
}

/**
 * Backend gate. A bare hash (the hash text, or the raw 32-byte digest) is
 * refused by name. Every other byte string that is not
 * `demos-tx:v1:<pinned chain id>:<64 hex>` is a domain-prefix refusal.
 */
function authorizePreimage(bytes: Uint8Array, chainId: string): void {
  assertChainId(chainId);
  if (!(bytes instanceof Uint8Array)) {
    throw new SignerIsolationError("domain_prefix_refused", "preimage must be bytes");
  }
  if (bytes.byteLength === 32) {
    throw new SignerIsolationError(
      "bare_hash_refused",
      "refusing to sign a raw 32-byte digest",
    );
  }
  const text = Buffer.from(bytes).toString("utf8");
  if (HASH_64.test(text)) {
    throw new SignerIsolationError(
      "bare_hash_refused",
      "refusing to sign a bare transaction hash",
    );
  }
  const prefix = `${DEMOS_TX_DOMAIN}${chainId}:`;
  if (!text.startsWith(prefix)) {
    throw new SignerIsolationError(
      "domain_prefix_refused",
      "preimage is outside demos-tx:v1 for the pinned chain",
    );
  }
  const txHash = text.slice(prefix.length);
  if (!HASH_64.test(txHash)) {
    throw new SignerIsolationError(
      "domain_prefix_refused",
      "preimage tail is not one transaction hash",
    );
  }
}

function generateEd25519(): { privateKey: KeyObject; publicKey: Uint8Array } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const der = Buffer.from(publicKey.export({ format: "der", type: "spki" }));
  const prefix = der.subarray(0, SPKI_PREFIX.length);
  const raw = der.subarray(SPKI_PREFIX.length);
  if (!prefix.equals(SPKI_PREFIX) || raw.length !== 32) {
    throw new Error("ed25519 public key export was not SPKI");
  }
  return { privateKey, publicKey: Uint8Array.from(raw) };
}

function publicKeyObject(raw: Uint8Array): KeyObject {
  return createPublicKey({
    key: Buffer.concat([SPKI_PREFIX, Buffer.from(raw)]),
    format: "der",
    type: "spki",
  });
}

function signEd25519(message: Uint8Array, privateKey: KeyObject): Uint8Array {
  const signature = sign(null, message, privateKey);
  if (signature.length !== 64) throw new Error("ed25519 signature length");
  return Uint8Array.from(signature);
}

function verifyEd25519(
  message: Uint8Array,
  signature: Uint8Array,
  publicKey: Uint8Array,
): boolean {
  if (signature.byteLength !== 64 || publicKey.byteLength !== 32) return false;
  return verify(null, message, publicKeyObject(publicKey), signature);
}

function copyPolicy(input: SignerPolicy): SignerPolicy {
  assertChainId(input.chainId);
  if (!ASSET.test(input.asset)) {
    throw new SignerIsolationError("request_invalid", "asset is not pinned");
  }
  if (typeof input.maximumAmount !== "bigint" || input.maximumAmount < 1n) {
    throw new SignerIsolationError("spend_limit", "per-tx ceiling must be a positive amount");
  }
  if (!Number.isSafeInteger(input.nextNonce) || input.nextNonce < 0) {
    throw new SignerIsolationError("nonce_binding", "next nonce is not a safe non-negative integer");
  }
  return {
    chainId: input.chainId,
    asset: input.asset,
    maximumAmount: input.maximumAmount,
    nextNonce: input.nextNonce,
  };
}

function createIsolatedSigner(
  policyInput: SignerPolicy,
  publicKey: Uint8Array,
  backend: DomainBackend,
): IsolatedSigner {
  const policy = copyPolicy(policyInput);
  const lane = { nextNonce: policy.nextNonce };
  let busy = false;

  async function signTransaction(request: IsolatedTxRequest): Promise<Uint8Array> {
    if (busy) {
      throw new SignerIsolationError("signer_busy", "a signature is already in progress");
    }
    busy = true;
    try {
      if (
        request === null ||
        typeof request !== "object" ||
        typeof request.chainId !== "string" ||
        typeof request.asset !== "string" ||
        typeof request.payee !== "string" ||
        typeof request.amount !== "bigint" ||
        !Number.isSafeInteger(request.nonce) ||
        !(request.body instanceof Uint8Array)
      ) {
        throw new SignerIsolationError("request_invalid", "transaction request is malformed");
      }
      assertChainId(request.chainId);
      if (request.chainId !== policy.chainId) {
        throw new SignerIsolationError("chain_pin", "signer is pinned to a different chain");
      }
      if (!ASSET.test(request.asset) || !PAYEE.test(request.payee)) {
        throw new SignerIsolationError("request_invalid", "asset or payee is malformed");
      }
      const body = Buffer.from(request.body);
      const expected = canonicalBody({
        chainId: request.chainId,
        nonce: request.nonce,
        asset: request.asset,
        amount: request.amount,
        payee: request.payee,
      });
      if (!body.equals(expected)) {
        throw new SignerIsolationError(
          "body_binding",
          "body is not the canonical transaction committed to the hash",
        );
      }
      if (request.asset !== policy.asset) {
        throw new SignerIsolationError("asset_unpinned", "asset is outside the signer policy");
      }
      if (request.amount < 1n || request.amount > policy.maximumAmount) {
        throw new SignerIsolationError("spend_limit", "amount exceeds the per-tx ceiling");
      }
      if (request.nonce < lane.nextNonce) {
        throw new SignerIsolationError("nonce_replay", "nonce was already used on this lane");
      }
      if (request.nonce !== lane.nextNonce) {
        throw new SignerIsolationError("nonce_binding", "nonce is not the next nonce on this lane");
      }
      const preimage = demosTxPreimage(policy.chainId, sha256Hex(body));
      authorizePreimage(preimage, policy.chainId);
      const signature = await backend.signDomainPreimage(preimage);
      if (signature.byteLength !== 64) {
        throw new SignerIsolationError("request_invalid", "backend returned a non-signature");
      }
      lane.nextNonce += 1;
      return signature;
    } finally {
      busy = false;
    }
  }

  return Object.freeze({
    chainId: policy.chainId,
    publicKey: Uint8Array.from(publicKey),
    signTransaction,
  });
}

function recordAfterSign(
  probe: Probe,
  chainId: string,
  signPreimage: (preimage: Uint8Array) => Uint8Array,
): (preimage: Uint8Array) => Promise<Uint8Array> {
  return async (preimage) => {
    authorizePreimage(preimage, chainId);
    await probe.beforeSign?.(preimage);
    const signature = signPreimage(preimage);
    probe.calls.push(Uint8Array.from(preimage));
    return signature;
  };
}

function createEmbeddedBackend(chainId: string, probe: Probe): {
  backend: DomainBackend;
  publicKey: Uint8Array;
} {
  const { privateKey, publicKey } = generateEd25519();
  return {
    publicKey,
    backend: {
      kind: "embedded",
      signDomainPreimage: recordAfterSign(probe, chainId, (preimage) =>
        signEd25519(preimage, privateKey),
      ),
    },
  };
}

function createHsmBackend(chainId: string, probe: Probe): {
  backend: DomainBackend;
  publicKey: Uint8Array;
  handle: { readonly kind: "hsm"; readonly keyId: string; sign(preimage: Uint8Array): Promise<Uint8Array> };
} {
  const { privateKey, publicKey } = generateEd25519();
  const signDomainPreimage = recordAfterSign(probe, chainId, (preimage) =>
    signEd25519(preimage, privateKey),
  );
  const handle = Object.freeze({
    kind: "hsm" as const,
    keyId: `hsm:${chainId}`,
    sign: signDomainPreimage,
  });
  return { publicKey, handle, backend: { kind: "hsm", signDomainPreimage } };
}

function createKmsBackend(chainId: string, probe: Probe): {
  backend: DomainBackend;
  publicKey: Uint8Array;
  client: { readonly keyId: string; sign(message: Uint8Array): Promise<Uint8Array> };
} {
  const { privateKey, publicKey } = generateEd25519();
  const signDomainPreimage = recordAfterSign(probe, chainId, (preimage) =>
    signEd25519(preimage, privateKey),
  );
  const client = Object.freeze({
    keyId: `kms:${chainId}`,
    sign: signDomainPreimage,
  });
  return { publicKey, client, backend: { kind: "kms", signDomainPreimage } };
}

function createShare(shareId: string, chainId: string): MpcShare {
  const { privateKey, publicKey } = generateEd25519();
  return Object.freeze({
    shareId,
    publicKey: Uint8Array.from(publicKey),
    async accept(preimage: Uint8Array) {
      authorizePreimage(preimage, chainId);
      return signEd25519(preimage, privateKey);
    },
  });
}

function createMpcBackend(
  chainId: string,
  probe: Probe,
  shares: readonly [MpcShare, MpcShare],
): { backend: DomainBackend; publicKey: Uint8Array } {
  const { privateKey, publicKey } = generateEd25519();
  return {
    publicKey,
    backend: {
      kind: "mpc",
      async signDomainPreimage(preimage) {
        authorizePreimage(preimage, chainId);
        await probe.beforeSign?.(preimage);
        const partials = await Promise.all(shares.map((share) => share.accept(preimage)));
        for (let index = 0; index < shares.length; index += 1) {
          const share = shares[index];
          const partial = partials[index];
          if (
            share === undefined ||
            partial === undefined ||
            !verifyEd25519(preimage, partial, share.publicKey)
          ) {
            throw new SignerIsolationError(
              "mpc_share_refused",
              "a share did not sign the domain preimage",
            );
          }
        }
        const signature = signEd25519(preimage, privateKey);
        probe.calls.push(Uint8Array.from(preimage));
        return signature;
      },
    },
  };
}

function openSigner(
  kind: AdapterKind,
  policy: SignerPolicy,
  probe: Probe = { calls: [] },
  shares?: readonly [MpcShare, MpcShare],
): { signer: IsolatedSigner; backend: DomainBackend; probe: Probe } {
  const opened =
    kind === "embedded" ? createEmbeddedBackend(policy.chainId, probe) :
    kind === "hsm" ? createHsmBackend(policy.chainId, probe) :
    kind === "kms" ? createKmsBackend(policy.chainId, probe) :
    createMpcBackend(
      policy.chainId,
      probe,
      shares ?? [createShare("share-a", policy.chainId), createShare("share-b", policy.chainId)],
    );
  return {
    probe,
    backend: opened.backend,
    signer: createIsolatedSigner(policy, opened.publicKey, opened.backend),
  };
}

function policy(patch: Partial<SignerPolicy> = {}): SignerPolicy {
  return {
    chainId: CHAIN_A,
    asset: ASSET_A,
    maximumAmount: CEILING,
    nextNonce: FIRST_NONCE,
    ...patch,
  };
}

function request(
  fields: SignerPolicy,
  patch: Partial<Omit<IsolatedTxRequest, "body">> = {},
): IsolatedTxRequest {
  const filled = {
    chainId: fields.chainId,
    nonce: fields.nextNonce,
    asset: fields.asset,
    amount: fields.maximumAmount,
    payee: PAYEE_A,
    ...patch,
  };
  return { ...filled, body: canonicalBody(filled) };
}

function onlyCall(probe: Probe): Uint8Array {
  expect(probe.calls).toHaveLength(1);
  const seen = probe.calls[0];
  if (seen === undefined) throw new Error("missing recorded preimage");
  return seen;
}

const KINDS = ["embedded", "hsm", "kms", "mpc"] as const;

describe("RFC 005 signer isolation", () => {
  it("authorizes only the exact demos-tx:v1 preimage", () => {
    const hash = "d".repeat(64);
    const exact = demosTxPreimage(CHAIN_A, hash);
    expect(Buffer.from(exact).toString("utf8")).toBe(`${DEMOS_TX_DOMAIN}${CHAIN_A}:${hash}`);
    expect(() => authorizePreimage(exact, CHAIN_A)).not.toThrow();
    expect(() => authorizePreimage(Buffer.from(hash, "utf8"), CHAIN_A)).toThrow(
      expect.objectContaining({ code: "bare_hash_refused" }),
    );
    expect(() => authorizePreimage(Buffer.from(hash, "hex"), CHAIN_A)).toThrow(
      expect.objectContaining({ code: "bare_hash_refused" }),
    );
    expect(() =>
      authorizePreimage(Buffer.from(`dacs-listing:v1:${hash}`, "utf8"), CHAIN_A),
    ).toThrow(expect.objectContaining({ code: "domain_prefix_refused" }));
    expect(() => authorizePreimage(demosTxPreimage(CHAIN_B, hash), CHAIN_A)).toThrow(
      expect.objectContaining({ code: "domain_prefix_refused" }),
    );
    expect(() =>
      authorizePreimage(Buffer.from(`${DEMOS_TX_DOMAIN}${CHAIN_A}:${hash}ff`, "utf8"), CHAIN_A),
    ).toThrow(expect.objectContaining({ code: "domain_prefix_refused" }));
    expect(() => demosTxPreimage(CHAIN_A, hash.toUpperCase())).toThrow(
      expect.objectContaining({ code: "domain_prefix_refused" }),
    );
    expect(() => demosTxPreimage("eip155:1", hash)).toThrow(
      expect.objectContaining({ code: "chain_id_invalid" }),
    );
  });

  it.each(KINDS)("%s exposes no private key and no bare-hash entry point", (kind) => {
    const { signer, backend } = openSigner(kind, policy());
    expect(Object.getOwnPropertyNames(signer).sort()).toEqual([
      "chainId",
      "publicKey",
      "signTransaction",
    ]);
    expect(signer.publicKey).toHaveLength(32);
    expect(signer).not.toHaveProperty("privateKey");
    expect(signer).not.toHaveProperty("seed");
    expect(signer).not.toHaveProperty("sign");
    expect(signer).not.toHaveProperty("signHash");
    expect(signer).not.toHaveProperty("exportPrivateKey");
    expect(Object.getOwnPropertyNames(backend)).not.toContain("privateKey");
    expect(Object.getOwnPropertyNames(backend)).not.toContain("seed");
  });

  it.each(KINDS)("%s pins the signer to one chain id", async (kind) => {
    const pinned = policy();
    const { signer, probe } = openSigner(kind, pinned);
    const other = request(policy({ chainId: CHAIN_B }));
    await expect(signer.signTransaction(other)).rejects.toMatchObject({ code: "chain_pin" });
    expect(probe.calls).toHaveLength(0);

    const crossed = request(pinned);
    const foreignBody = canonicalBody({
      chainId: CHAIN_B,
      nonce: crossed.nonce,
      asset: crossed.asset,
      amount: crossed.amount,
      payee: crossed.payee,
    });
    await expect(
      signer.signTransaction({ ...crossed, body: foreignBody }),
    ).rejects.toMatchObject({ code: "body_binding" });
    expect(probe.calls).toHaveLength(0);

    const signature = await signer.signTransaction(request(pinned));
    expect(signature).toHaveLength(64);
    expect(probe.calls).toHaveLength(1);
  });

  it.each(KINDS)("%s enforces the per-tx spend ceiling before the key is used", async (kind) => {
    const pinned = policy();
    const { signer, probe } = openSigner(kind, pinned);
    await expect(
      signer.signTransaction(request(pinned, { amount: CEILING + 1n })),
    ).rejects.toMatchObject({ code: "spend_limit" });
    await expect(
      signer.signTransaction(request(pinned, { amount: 0n })),
    ).rejects.toMatchObject({ code: "spend_limit" });
    await expect(
      signer.signTransaction(request(pinned, { asset: "USDC" })),
    ).rejects.toMatchObject({ code: "asset_unpinned" });

    const honest = request(pinned);
    const inflated = canonicalBody({
      chainId: honest.chainId,
      nonce: honest.nonce,
      asset: honest.asset,
      amount: CEILING + 50n,
      payee: honest.payee,
    });
    await expect(
      signer.signTransaction({ ...honest, amount: CEILING, body: inflated }),
    ).rejects.toMatchObject({ code: "body_binding" });
    expect(probe.calls).toHaveLength(0);

    const signature = await signer.signTransaction(request(pinned, { amount: CEILING }));
    expect(signature).toHaveLength(64);
    expect(probe.calls).toHaveLength(1);
  });

  it.each(KINDS)("%s signs only demos-tx:v1:<chain id>:<hash>", async (kind) => {
    const pinned = policy();
    const { signer, probe } = openSigner(kind, pinned);
    const tx = request(pinned, { amount: 25n });
    const hash = sha256Hex(tx.body);
    const preimage = demosTxPreimage(pinned.chainId, hash);
    const signature = await signer.signTransaction(tx);
    const seen = onlyCall(probe);

    expect(Buffer.from(seen).equals(Buffer.from(preimage))).toBe(true);
    expect(Buffer.from(seen).toString("utf8")).toBe(`${DEMOS_TX_DOMAIN}${CHAIN_A}:${hash}`);
    expect(verifyEd25519(preimage, signature, signer.publicKey)).toBe(true);
    expect(verifyEd25519(Buffer.from(hash, "utf8"), signature, signer.publicKey)).toBe(false);
    expect(
      verifyEd25519(Buffer.from(`dacs-listing:v1:${hash}`, "utf8"), signature, signer.publicKey),
    ).toBe(false);
    expect(
      verifyEd25519(demosTxPreimage(CHAIN_B, hash), signature, signer.publicKey),
    ).toBe(false);
  });

  it.each(KINDS)("%s rejects bare-hash signing inside the backend", async (kind) => {
    const pinned = policy();
    const { signer, backend, probe } = openSigner(kind, pinned);
    const hash = "e".repeat(64);
    await expect(backend.signDomainPreimage(Buffer.from(hash, "utf8"))).rejects.toMatchObject({
      code: "bare_hash_refused",
    });
    await expect(backend.signDomainPreimage(Buffer.from(hash, "hex"))).rejects.toMatchObject({
      code: "bare_hash_refused",
    });
    await expect(
      backend.signDomainPreimage(Buffer.from(`dacs-agreement:v1:${hash}`, "utf8")),
    ).rejects.toMatchObject({ code: "domain_prefix_refused" });
    await expect(
      signer.signTransaction(hash as unknown as IsolatedTxRequest),
    ).rejects.toMatchObject({ code: "request_invalid" });
    expect(probe.calls).toHaveLength(0);
  });

  it.each(KINDS)("%s binds the nonce lane", async (kind) => {
    const pinned = policy();
    const { signer, probe } = openSigner(kind, pinned);
    const first = request(pinned);
    await signer.signTransaction(first);
    await expect(signer.signTransaction(first)).rejects.toMatchObject({ code: "nonce_replay" });
    await expect(
      signer.signTransaction(request(pinned, { nonce: FIRST_NONCE + 2 })),
    ).rejects.toMatchObject({ code: "nonce_binding" });
    await signer.signTransaction(request(pinned, { nonce: FIRST_NONCE + 1 }));
    expect(probe.calls).toHaveLength(2);
  });

  it("holds a single flight across the key", async () => {
    const pinned = policy();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const probe: Probe = { calls: [], beforeSign: () => gate };
    const { signer } = openSigner("embedded", pinned, probe);
    const pending = signer.signTransaction(request(pinned));
    await expect(signer.signTransaction(request(pinned))).rejects.toMatchObject({
      code: "signer_busy",
    });
    if (release === undefined) throw new Error("sign gate was not installed");
    release();
    expect(await pending).toHaveLength(64);
    expect(probe.calls).toHaveLength(1);
  });

  it("withholds the MPC release signature when a share refuses", async () => {
    const pinned = policy();
    const probe: Probe = { calls: [] };
    const refusing: MpcShare = Object.freeze({
      shareId: "share-b",
      publicKey: Uint8Array.from(Buffer.alloc(32, 7)),
      accept: async () => {
        throw new SignerIsolationError("mpc_share_refused", "share refused the preimage");
      },
    });
    const { signer } = openSigner("mpc", pinned, probe, [
      createShare("share-a", pinned.chainId),
      refusing,
    ]);
    await expect(signer.signTransaction(request(pinned))).rejects.toMatchObject({
      code: "mpc_share_refused",
    });
    expect(probe.calls).toHaveLength(0);
    await expect(createShare("share-a", pinned.chainId).accept(Buffer.from("ab".repeat(32), "hex")))
      .rejects.toMatchObject({ code: "bare_hash_refused" });
  });

  it("HSM and KMS handles do not carry key material", () => {
    const probe: Probe = { calls: [] };
    const hsm = createHsmBackend(CHAIN_A, probe);
    const kms = createKmsBackend(CHAIN_A, probe);
    expect(Object.getOwnPropertyNames(hsm.handle).sort()).toEqual(["keyId", "kind", "sign"]);
    expect(hsm.handle.keyId).toBe(`hsm:${CHAIN_A}`);
    expect(Object.getOwnPropertyNames(kms.client).sort()).toEqual(["keyId", "sign"]);
    expect(kms.client.keyId).toBe(`kms:${CHAIN_A}`);
    expect(hsm.handle).not.toHaveProperty("privateKey");
    expect(kms.client).not.toHaveProperty("privateKey");
  });
});
