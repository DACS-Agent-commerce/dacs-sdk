// Request-level Demos node double for signature-domain tests.
// Answers at Axios and fetch boundaries so demosdk runs its real getNetworkInfo cache and real Ed25519 signing.
import { randomBytes } from "node:crypto";
import { Demos } from "@kynesyslabs/demosdk/websdk";
import axios, { type AxiosAdapter, type InternalAxiosRequestConfig } from "axios";
import { vi } from "vitest";

import {
  createInMemoryDemosWriteJournal,
  DemosAdapter,
  type DemosWriteJournalRecord,
} from "../../src/substrate/index.js";
import { createPayDemRail, type PayDemPreparedTransfer } from "../../src/rails/payDem.js";
import { nodeBroadcastAnswer } from "./node-transaction-answer.mjs";

export const INACTIVE_NETWORK_INFO = Object.freeze({
  forks: {
    osDenomination: { activationHeight: 0, activated: true, currentHeight: 198175 },
    signatureDomain: { activationHeight: null, activated: false, currentHeight: 198175 },
  },
  chainId: 1,
});

export function activeNetworkInfo(chainId = 1, activationHeight = 0) {
  return {
    forks: {
      osDenomination: { activationHeight: 0, activated: true, currentHeight: 198175 },
      signatureDomain: { activationHeight, activated: true, currentHeight: 198175 },
    },
    chainId,
  };
}

export interface NodeRpcPost {
  readonly method: string;
  readonly message?: string;
  readonly extra?: string;
  readonly data?: Record<string, unknown>;
}

interface StoredTransaction {
  readonly hash: string;
  readonly content: Record<string, unknown>;
  readonly signature: unknown;
  readonly blockNumber: number;
}

const OS_PER_DEM = 1_000_000_000n;
const CHAIN_ID_GENESIS_HASH = "a".repeat(64);
const stockAdapter = axios.defaults.adapter;

export class SignatureDomainNodeDouble {
  readonly rpc: string;
  readonly secret: string;
  readonly payee: string;
  readonly posts: NodeRpcPost[] = [];
  readonly confirms: unknown[] = [];
  readonly broadcasts: unknown[] = [];
  readonly chain = new Map<string, StoredTransaction>();
  private nextBlock = 42;
  private networkInfoHandler: () => Promise<unknown> | unknown;

  constructor(rpc: string, networkInfo: () => Promise<unknown> | unknown = () => INACTIVE_NETWORK_INFO) {
    this.rpc = rpc;
    // Fresh wallet mnemonic generated inside the test, never a hardcoded secret.
    this.secret = new Demos().newMnemonic();
    this.payee = `0x${randomBytes(32).toString("hex")}`;
    this.networkInfoHandler = networkInfo;
  }

  setNetworkInfo(handler: () => Promise<unknown> | unknown): void {
    this.networkInfoHandler = handler;
  }

  networkInfoRequests(): number {
    return this.posts.filter((post) => post.message === "getNetworkInfo").length;
  }

  install(): () => void {
    const adapter: AxiosAdapter = async (config: InternalAxiosRequestConfig) => {
      if ((config.method ?? "get").toLowerCase() === "get") {
        const url = String(config.url ?? "");
        const match = /\/storage-program\/([^/?#]+)/.exec(url);
        if (match) {
          const address = decodeURIComponent(match[1]!);
          const found = [...this.chain.values()].reverse().find((tx) => tx.content.to === address);
          if (!found) {
            return { data: { error: "not found" }, status: 404, statusText: "Not Found", headers: {}, config };
          }
          const payload = (found.content.data as [string, Record<string, unknown>])[1]!;
          return {
            data: {
              success: true,
              storageAddress: address,
              owner: found.content.from,
              programName: payload.programName,
              data: payload.data,
              ...(payload.metadata === undefined ? {} : { metadata: payload.metadata }),
              createdByTx: found.hash,
              lastModifiedByTx: found.hash,
              interactionTxs: [found.hash],
            },
            status: 200,
            statusText: "OK",
            headers: {},
            config,
          };
        }
        return { data: { ok: true }, status: 200, statusText: "OK", headers: {}, config };
      }
      const body = JSON.parse(String(config.data ?? "{}")) as Record<string, unknown>;
      const data = await this.handleRpc(body);
      return { data, status: 200, statusText: "OK", headers: {}, config };
    };
    axios.defaults.adapter = adapter;

    vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const data = await this.handleRpc(body);
      return new Response(JSON.stringify(data), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    return () => {
      axios.defaults.adapter = stockAdapter;
      vi.unstubAllGlobals();
    };
  }

  private async handleRpc(body: Record<string, unknown>): Promise<unknown> {
    const method = String(body.method ?? "");
    const params = Array.isArray(body.params) ? body.params : [];
    const first = (params[0] ?? {}) as Record<string, unknown>;
    const message = typeof first.message === "string" ? first.message : undefined;
    const extra = typeof first.extra === "string" ? first.extra : undefined;
    const data = (first.data ?? undefined) as Record<string, unknown> | undefined;
    this.posts.push({ method, message, extra, data });

    if (method === "nodeCall") {
      return this.handleNodeCall(message ?? "", data ?? {});
    }
    if (method === "execute") {
      return this.handleExecute(extra ?? "", data);
    }
    return { result: 200, response: {} };
  }

  private async handleNodeCall(message: string, data: Record<string, unknown>): Promise<unknown> {
    switch (message) {
      case "getChainIdentity":
        return {
          result: 200,
          response: {
            chainId: null,
            genesisHash: CHAIN_ID_GENESIS_HASH,
            genesisDataHash: "b".repeat(64),
          },
        };
      case "getNetworkInfo": {
        const reply = await this.networkInfoHandler();
        if (
          reply !== null &&
          typeof reply === "object" &&
          "result" in reply &&
          typeof (reply as { result?: unknown }).result === "number"
        ) {
          return reply;
        }
        return { result: 200, response: reply };
      }
      case "getNetworkParameters":
        return { result: 200, response: { networkFee: 1, rpcFee: 0 } };
      case "getAddressInfo":
        return {
          result: 200,
          response: {
            balance: (1_000n * OS_PER_DEM).toString(),
            nonce: this.chain.size,
          },
        };
      case "getAddressNonce":
        return { result: 200, response: this.chain.size };
      case "getLastBlockNumber":
        return { result: 200, response: this.nextBlock };
      case "getBlockByNumber": {
        const blockNumber = Number(data.blockNumber ?? 0);
        if (blockNumber === 0) {
          return {
            result: 200,
            response: {
              number: 0,
              hash: CHAIN_ID_GENESIS_HASH,
              status: "confirmed",
              content: { timestamp: 1, ordered_transactions: [] },
              validation_data: { signatures: ["genesis-sig"] },
            },
          };
        }
        const hashes = [...this.chain.values()]
          .filter((tx) => tx.blockNumber === blockNumber)
          .map((tx) => tx.hash);
        return {
          result: 200,
          response: {
            number: blockNumber,
            hash: `block-${blockNumber}`,
            status: "confirmed",
            content: { timestamp: 120 + blockNumber, ordered_transactions: hashes },
            validation_data: { signatures: ["validator-sig"] },
          },
        };
      }
      case "getTransactionStatus": {
        const hash = String(data.hash ?? "");
        const tx = this.chain.get(hash);
        return {
          result: 200,
          response: tx
            ? { state: "included", blockNumber: tx.blockNumber }
            : { state: "unknown" },
        };
      }
      case "getTxByHash": {
        const hash = String(data.hash ?? "");
        const tx = this.chain.get(hash);
        if (!tx) return { result: 200, response: null };
        const { reference_block: refBlock, ...contentWithoutRef } = tx.content;
        return {
          result: 200,
          response: {
            hash: tx.hash,
            status: "confirmed",
            blockNumber: tx.blockNumber,
            content: contentWithoutRef,
            signature: tx.signature,
            ...(refBlock === undefined ? {} : { attrs: { reference_block: refBlock } }),
          },
        };
      }
      case "getStorageProgram": {
        const address = String(data.storageAddress ?? "");
        const found = [...this.chain.values()].reverse().find((tx) => tx.content.to === address);
        if (!found) return { result: 404, response: { error: "not found" } };
        const payload = (found.content.data as [string, Record<string, unknown>])[1];
        return {
          result: 200,
          response: {
            success: true,
            storageAddress: address,
            owner: found.content.from,
            programName: payload.programName,
            data: payload.data,
            metadata: payload.metadata,
            createdByTx: found.hash,
            lastModifiedByTx: found.hash,
            interactionTxs: [found.hash],
          },
        };
      }
      case "getStorageProgramsByOwner":
      case "searchStoragePrograms":
        return { result: 200, response: [] };
      case "getStorageProgramLimits":
        return { result: 200, response: { maxDataBytes: 1_048_576, maxProgramsPerOwner: 1000 } };
      default:
        return { result: 200, response: {} };
    }
  }

  private handleExecute(extra: string, data: Record<string, unknown> | undefined): unknown {
    if (extra === "confirmTx") {
      this.confirms.push(data);
      const tx = data as { hash: string; content: Record<string, unknown>; signature: unknown };
      return {
        result: 200,
        response: {
          data: {
            valid: true,
            transaction: tx,
            gas_operation: {
              fees: (tx.content.transaction_fee as Record<string, unknown>) ?? {
                network_fee: "1000000000",
                rpc_fee: "0",
                additional_fee: "0",
              },
            },
          },
        },
      };
    }
    if (extra === "broadcastTx") {
      this.broadcasts.push(data);
      const tx = (data as {
        response?: { data?: { transaction?: { hash: string; content: Record<string, unknown>; signature: unknown } } };
      })?.response?.data?.transaction;
      if (tx) {
        this.nextBlock += 1;
        this.chain.set(tx.hash, {
          hash: tx.hash,
          content: tx.content,
          signature: tx.signature,
          blockNumber: this.nextBlock,
        });
        return nodeBroadcastAnswer(tx.hash);
      }
      return { result: 200, response: "{}" };
    }
    return { result: 200, response: {} };
  }
}

let rpcSeq = 0;
export function nextDoubleRpc(): string {
  rpcSeq += 1;
  return `https://sig-domain-node-${rpcSeq}.test`;
}

export async function createPaymentHarness(options: {
  networkInfo?: () => Promise<unknown> | unknown;
  statusRequestTimeoutMs?: number;
} = {}) {
  const node = new SignatureDomainNodeDouble(nextDoubleRpc(), options.networkInfo);
  const uninstall = node.install();
  const saved: PayDemPreparedTransfer[] = [];
  const signSpy = vi.spyOn(Demos.prototype, "sign");
  const rail = await createPayDemRail({
    rpc: node.rpc,
    secret: node.secret,
    maxTotalDebitOs: 10n * OS_PER_DEM,
    statusRequestTimeoutMs: options.statusRequestTimeoutMs ?? 500,
    transactionRecordTimeoutMs: 500,
    inclusionTimeoutMs: 500,
    inclusionPollIntervalMs: 1,
    journalPreparedTransfer: async (entry) => {
      saved.push(entry);
    },
  });
  return {
    node,
    rail,
    saved,
    signSpy,
    cleanup() {
      signSpy.mockRestore();
      uninstall();
    },
  };
}

export async function createStorageHarness(options: {
  networkInfo?: () => Promise<unknown> | unknown;
} = {}) {
  const node = new SignatureDomainNodeDouble(nextDoubleRpc(), options.networkInfo);
  const uninstall = node.install();
  const journal = createInMemoryDemosWriteJournal();
  const signSpy = vi.spyOn(Demos.prototype, "sign");
  const adapter = new DemosAdapter({
    rpc: node.rpc,
    secret: node.secret,
    chainIdentity: CHAIN_ID_GENESIS_HASH,
    writeJournal: journal,
  });
  await adapter.connect();
  const walletKey = { chainIdentity: CHAIN_ID_GENESIS_HASH, wallet: adapter.getAddress().toLowerCase() };
  return {
    node,
    adapter,
    journal,
    signSpy,
    async rows(): Promise<readonly DemosWriteJournalRecord[]> {
      const lease = await journal.acquire(walletKey);
      await lease.release();
      return lease.snapshot.records;
    },
    cleanup() {
      signSpy.mockRestore();
      uninstall();
    },
  };
}
