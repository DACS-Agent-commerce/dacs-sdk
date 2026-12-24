type Members = Record<string, unknown>;
interface SignedTransaction { hash: string; content: Members; signature: unknown }

export function nodeTransactionAnswer(signed: SignedTransaction, members?: Members): Members & SignedTransaction & { attrs: Members };
export function nodeBroadcastAnswer(hash: string): { result: 200; response: null; require_reply: false; extra: Members & { hash: string } };
export function nodeInclusionAnswer(transaction: { blockNumber: number } | null, members?: Members): Members;
export function nodeInclusionForms(blockNumber: number): { pending: Members; committed: Members; withoutResult: Members[] };
export function unreadableInclusions(blockNumber: number): Record<string, Members>;
export function nodeStorageAnswer(signed: { content: Members }, members?: Members): Members;
export function nodeHistoryPage(rows: unknown[], request: { type: string; start: number; limit: number }): unknown[];
export function nodeSearchRow(storage: Members): Members;
export function signedCreateContent(content: Members, options: { referenceBlock?: number; addressLast?: boolean }): Members;
export function signedFromRecordedCreate(answer: Members & { content: Members; signature: unknown }, binding: { network: string; chainIdentity: string }): SignedTransaction;
export function unprovedReferenceBlocks(served: Members, referenceBlock: number): Record<string, Members>;
