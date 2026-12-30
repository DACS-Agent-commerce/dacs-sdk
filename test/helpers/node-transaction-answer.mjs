// The forms a Demos node returns an executed transaction and the storage program it made in, for scripted nodes in tests.
import { createHash } from 'node:crypto';

const MEMBERS = ['type', 'from', 'to', 'from_ed25519_address', 'amount', 'nonce', 'timestamp', 'transaction_fee', 'data', 'gcr_edits'];
const amountForm = (value) => (typeof value === 'string' && Number.isSafeInteger(Number(value)) ? Number(value) : value);

/**
 * The `getTxByHash` answer for the transaction `signed` (`{ hash, content, signature }`): the nonce and timestamp as text, the
 * amount and fees as numbers, the transaction's own hash in each of its `gcr_edits`, `reference_block` in `attrs`, and no
 * `network` or `chainIdentity`. `members` replaces or adds members of the answer, such as `status` or `blockNumber`.
 */
export function nodeTransactionAnswer(signed, members = {}) {
  const { hash, content, signature } = structuredClone(signed);
  const { reference_block: referenceBlock, transaction_fee: fee } = content;
  const forms = {
    amount: amountForm(content.amount), nonce: String(content.nonce), timestamp: String(content.timestamp),
    transaction_fee: { ...fee, network_fee: amountForm(fee?.network_fee), rpc_fee: amountForm(fee?.rpc_fee), additional_fee: amountForm(fee?.additional_fee) },
    gcr_edits: content.gcr_edits?.map((edit) => ({ ...edit, txhash: hash })),
  };
  return { content: Object.fromEntries(MEMBERS.map((member) => [member, forms[member] ?? content[member]])), signature, ed25519_signature: null, hash,
    status: 'confirmed', blockNumber: 1, attrs: referenceBlock === undefined ? {} : { reference_block: referenceBlock }, ...members };
}

/** The `broadcastTx` answer for a transaction `hash` the node took: src/libs/network/endpointExecution.ts of node build b4f11efe2. */
export function nodeBroadcastAnswer(hash) {
  return { result: 200, response: null, require_reply: false, extra: { confirmationBlock: 102, lastBlockNumber: 100, published: true, hash, disposition: 'mempool' } };
}

/**
 * The `getTransactionStatus` answer for the `getTxByHash` answer `transaction` once the next block has recorded the result, or
 * for a hash the node does not hold (null). `members` replaces or adds members of an inclusion.
 */
export function nodeInclusionAnswer(transaction, members = {}) {
  if (!transaction) return { state: 'not-found' };
  const { blockNumber } = transaction;
  return { state: 'included', blockNumber, checkedThroughBlock: blockNumber + 1, resultCommittedInBlock: blockNumber + 1, ...members };
}

/** The `getTransactionStatus` answers for a transaction in block `blockNumber`, before and after the next block recorded its result, and of nodes without that field. */
export function nodeInclusionForms(blockNumber) {
  return {
    pending: { state: 'included', blockNumber, checkedThroughBlock: blockNumber, resultCommittedInBlock: null },
    committed: nodeInclusionAnswer({ blockNumber }),
    withoutResult: [{ state: 'included', blockNumber }, { state: 'included', blockNumber, checkedThroughBlock: blockNumber }],
  };
}

/** Status answers for a transaction in block `blockNumber` whose block numbers do not fit together, by name. */
export function unreadableInclusions(blockNumber) {
  const answer = (members) => nodeInclusionAnswer({ blockNumber }, members);
  return {
    'the result recorded in the including block itself': answer({ resultCommittedInBlock: blockNumber }),
    'the result recorded two blocks later': answer({ resultCommittedInBlock: blockNumber + 2, checkedThroughBlock: blockNumber + 2 }),
    'the result recorded past the last checked block': answer({ checkedThroughBlock: blockNumber }),
    'no result although the next block is checked': answer({ resultCommittedInBlock: null }),
    'a last checked block before the inclusion': answer({ checkedThroughBlock: blockNumber - 1 }),
  };
}

// String amounts count OS, numeric amounts count pre-fork DEM. Gas follows the same unit.
export function nativeSendEdits(input) {
  const gas = input.gas ?? (typeof input.amount === 'string' ? '1000000000' : 1);
  return [
    { type: 'balance', operation: 'remove', isRollback: false, account: input.payer, txhash: '', amount: input.amount },
    { type: 'balance', operation: 'add', isRollback: false, account: input.payee, txhash: '', amount: input.amount },
    { type: 'balance', operation: 'remove', isRollback: false, account: input.payer, txhash: '', amount: gas },
    { type: 'nonce', operation: 'add', isRollback: false, account: input.payer, txhash: '', amount: 1 },
  ];
}

/**
 * The content of a native payment as demosdk signs it: `amount` as text, no reference block, and balance and nonce edits for
 * `account`, the address of the ed25519 key, by default `from`.
 */
export function nativePaymentContent({ from, to, amount, nonce, timestamp, account = from }) {
  return { type: 'native', from, to, amount, data: ['native', { nativeOperation: 'send', args: [to, amount] }], nonce, timestamp,
    transaction_fee: { network_fee: '1000000000', rpc_fee: '1000000000', additional_fee: '0', rpc_address: null }, from_ed25519_address: account,
    gcr_edits: nativeSendEdits({ payer: account, payee: to, amount }) };
}

/**
 * The transaction `content` with its true hash and an ed25519 signature over `prefix` and that hash. `signHex` signs a text and
 * returns 0x hex; without `prefix` the signature is over the hash alone.
 */
export function signedTransaction(content, signHex, prefix = '') {
  const hash = createHash('sha256').update(JSON.stringify(content)).digest('hex');
  return { hash, content, signature: { type: 'ed25519', data: signHex(`${prefix}${hash}`) } };
}

/**
 * The `/storage-program/<address>` body of the program the signed CREATE `signed` made: its public members, and no
 * transaction. `members` replaces or adds members of the body.
 */
export function nodeStorageAnswer({ content }, members = {}) {
  const { programName, encoding, data, metadata, acl, storageLocation } = content.data[1], at = new Date(content.timestamp).toISOString();
  return structuredClone({ success: true, storageAddress: content.to, owner: content.from, programName, encoding, data, metadata, acl, storageLocation,
    sizeBytes: Buffer.byteLength(JSON.stringify(data)), createdAt: at, updatedAt: at, ...members });
}

/** The `searchStoragePrograms` row of the program whose `/storage-program/<address>` body is `storage`. */
export function nodeSearchRow({ storageAddress, programName, encoding, sizeBytes, storageLocation, createdAt, updatedAt }) {
  return { storageAddress, programName, encoding, sizeBytes, storageLocation, createdAt, updatedAt };
}

/** The page a `getTransactionHistory` request with `data` asks for from `rows`, an address's storage transactions, newest first. */
export function nodeHistoryPage(rows, { type, start, limit }) {
  if (type !== 'storageProgram' || !Number.isSafeInteger(start) || !Number.isSafeInteger(limit)) throw new Error(`TEST-unscripted-history-read:${type}`);
  return rows.slice(start, start + limit);
}

/**
 * `content` of a storage CREATE as the wallets sign it: sorted members, then `gcr_edits` and `reference_block`. A buyer's wallet
 * signs with `from_ed25519_address` after the sorted members, a seller's with it among them (`addressLast`). Without
 * `referenceBlock` the content has none.
 */
export function signedCreateContent(content, { referenceBlock, addressLast = false }) {
  const members = { ...content, amount: '0', from_ed25519_address: content.from,
    transaction_fee: { network_fee: '1000000000', rpc_fee: '0', additional_fee: '0', rpc_address: null } };
  const last = ['gcr_edits', 'reference_block', ...(addressLast ? ['from_ed25519_address'] : [])];
  return { ...Object.fromEntries(Object.keys(members).filter((member) => !last.includes(member)).sort().map((member) => [member, members[member]])),
    ...(addressLast ? { from_ed25519_address: content.from } : {}),
    gcr_edits: [{ type: 'nonce', operation: 'add', account: content.from, amount: 1, txhash: '', isRollback: false }], ...(referenceBlock === undefined ? {} : { reference_block: referenceBlock }) };
}

/**
 * The signed CREATE of a recorded `getTxByHash` answer that was signed with sorted members, `network` and `chainIdentity` and
 * without `reference_block`. Its hash is the recorded one only when that is how it was signed.
 */
export function signedFromRecordedCreate({ content: served, signature }, { network, chainIdentity }) {
  const fee = served.transaction_fee, members = { ...served, network, chainIdentity, amount: String(served.amount), nonce: Number(served.nonce), timestamp: Number(served.timestamp),
    transaction_fee: { ...fee, network_fee: String(fee.network_fee), rpc_fee: String(fee.rpc_fee), additional_fee: String(fee.additional_fee) } };
  const content = { ...Object.fromEntries(Object.keys(members).filter((member) => member !== 'gcr_edits').sort().map((member) => [member, members[member]])),
    gcr_edits: served.gcr_edits.map((edit) => ({ ...edit, txhash: '' })) };
  return { hash: createHash('sha256').update(JSON.stringify(content)).digest('hex'), content, signature };
}

/** Changes to the node's answer `served` for a transaction signed with `referenceBlock`, by name, that each must be refused. */
export function unprovedReferenceBlocks(served, referenceBlock) {
  const { content } = served, value = (reference_block) => ({ attrs: { reference_block } });
  return {
    'no attrs': { attrs: undefined }, 'attrs without the value': { attrs: {} }, 'a later value': value(referenceBlock + 1), 'an earlier value': value(referenceBlock - 1),
    'the value as text': value(String(referenceBlock)), 'a fraction': value(referenceBlock + 0.5), 'a negative value': value(-referenceBlock), 'a null value': value(null),
    'another value in the content': { content: { ...content, reference_block: referenceBlock + 1 } },
    'the signed value in the content and another in attrs': { content: { ...content, reference_block: referenceBlock }, ...value(referenceBlock + 1) },
    'another timestamp': { content: { ...content, timestamp: String(Number(content.timestamp) + 1) } }, 'another nonce': { content: { ...content, nonce: String(Number(content.nonce) + 1) } },
    'another amount': { content: { ...content, amount: content.amount + 1 } }, 'another fee': { content: { ...content, transaction_fee: { ...content.transaction_fee, rpc_fee: 7 } } },
    'another edit': { content: { ...content, gcr_edits: content.gcr_edits.map((edit) => ({ ...edit, amount: 2 })) } },
  };
}

/** The hash of block `number` above zero on the scripted node: its own for each block. */
export const testBlockHash = (number) => (Number(number) === 1 ? 'b'.repeat(64) : createHash('sha256').update(`TEST-block:${number}`).digest('hex'));
