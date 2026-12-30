// The balance and nonce edits (`content.gcr_edits`) a Demos node records for a
// confirmed native send, in the shape of test/fixtures/demos-node2-records.json:
// the payer's removal of the amount, the payee's credit of it, a gas burn
// removed from the payer, and the nonce edit. A string amount is post-fork OS;
// a number amount is pre-fork DEM, and the gas burn follows the same unit.
export interface NativeSendEditInput {
  payer: string;
  payee: string;
  amount: string | number;
  /** Gas burn removed from the payer; defaults to 1 DEM in the amount's unit. */
  gas?: string | number;
}

export type NativeSendEdit = Record<string, unknown>;

export function nativeSendEdits(input: NativeSendEditInput): NativeSendEdit[];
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
