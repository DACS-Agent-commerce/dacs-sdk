export interface ReferenceBlockNodeOptions {
  head?: number;
  rule?: "new" | "old";
  room10?: boolean;
  notFoundMode?: "400" | "404";
  expiredMode?: "fail" | "drop";
  failedState?: "failed" | "included";
  networkFee?: number;
  rpcFee?: number;
  address?: string;
  signHex?: (text: string) => string;
}

export interface MakeBlockResult {
  blockNumber: number;
  executed: string[];
  failed: string[];
  dropped: string[];
  refused: string[];
}

export interface ReferenceBlockNode {
  head: number;
  rule: "new" | "old";
  room10: boolean;
  notFoundMode: "400" | "404";
  expiredMode: "fail" | "drop";
  failedState: "failed" | "included";
  activationHeight: number | null;
  connection: string;
  number: number;
  confirms: any[];
  broadcasts: any[];
  onConfirm: (tx: any) => any;
  onBroadcast: (tx: any) => any;
  reply: (message: string, data: any) => any;
  room(): number;
  lastExecutableBlock(referenceBlock: number): number;
  inRoom(referenceBlock: number): boolean;
  inFailedListingRange(referenceBlock: number): boolean;
  blockHash(blockNumber: number): string;
  later(blocks?: number): void;
  reorg(toHead: number): void;
  record(transaction: any, status: string, blockNumber?: number): void;
  makeBlock(candidates?: any[], options?: { expiredMode?: "fail" | "drop" }): MakeBlockResult;
  land(hash: string): MakeBlockResult;
  injectConfirmed(hash: string): void;
  spend(content?: Record<string, unknown>): string;
  programs(logicalAddress: string): string[];
  handle(body: { method: string; params: any[] }): Promise<any>;
  fetchImpl(url: string | URL, init?: RequestInit): Promise<Response>;
}

export function createReferenceBlockNode(options?: ReferenceBlockNodeOptions): ReferenceBlockNode;
