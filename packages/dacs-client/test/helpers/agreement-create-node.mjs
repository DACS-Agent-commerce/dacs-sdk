// The scripted node of agreementCreateWorld, also given to the second process of agreement-create-child.mjs.
import { createHash } from 'node:crypto';
import { rc35NetworkInfo } from '../../../../test/helpers/rc35-node-answer.mjs';

export const IDENTITY = 'f'.repeat(64), BLOCK_SECONDS = 1_790_000_000;
const blockHash = number => number === 0 ? IDENTITY : number === 7 ? 'b'.repeat(64) : number.toString(16).padStart(64, '0');
const reply = (body) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });

// A node holding the buyer's account nonce and the CREATEs it took, each included in block 7. `hidden` leaves them unreadable, `status` is
// the one it reports for them, `listed` whether its block lists them and `indexed` whether its name index does. `calls` names every read, and `before(name)` runs ahead of each.
export function scriptedNode(signer) {
  const node = { blockHash, nonce: 6, head: 7, created: [], broadcasts: 0, hidden: false, status: 'confirmed', listed: true, indexed: true, calls: [], before: undefined };
  // The wallet retained a different transfer. Its block and the next one bind the result and the empty program address.
  node.otherTransfer = async ({ journal, pins }, { owner: from, nonce, nativeAddress }, by = signer) => {
    const content = { type: 'native', from, from_ed25519_address: from, to: '0x' + '3'.repeat(64), nonce,
      gcr_edits: [{ type: 'nonce', account: from, operation: 'add', amount: 1 }] };
    const hash = createHash('sha256').update(JSON.stringify(content)).digest('hex');
    const signedTransaction = { content, hash, ...(by ? { signature: { type: 'ed25519', data: by.signHex(hash) } } : {}) };
    await journal.put('devnet/native-transfer/' + hash, { stage: 'observed', nonce, hash, signedTransaction, networkBinding: pins });
    const body = { ...signedTransaction, status: 'confirmed', blockNumber: 4 };
    const status = { state: 'included', blockNumber: 4, checkedThroughBlock: 5, resultCommittedInBlock: 5 };
    const parent = { number: 4, status: 'confirmed', hash: '4'.repeat(64), content: { number: 4, ordered_transactions: [hash] } };
    const anchor = { number: 5, status: 'confirmed', hash: '5'.repeat(64),
      content: { number: 5, previousHash: parent.hash, native_tables_hashes: { native_storage_programs: '0'.repeat(64) } } };
    const proof = { asOfBlock: 4, anchor, anchorParent: parent,
      proofs: [{ storageAddress: nativeAddress, record: null, terminal: { kind: 'empty' }, siblings: [] }] };
    node.readSpend = ({ message, data } = {}) => {
      if (message === 'getTransactionHistory') return [body];
      if (message === 'getTransactionStatus' && data.hash === hash) return status;
      if (message === 'getTxByHash' && data.hash === hash) return body;
      if (message === 'getStorageProof' && data.storageAddresses[0] === nativeAddress) return proof;
      if (message === 'getBlockByNumber') return { 4: parent, 5: anchor }[data.blockNumber];
    };
    return proof;
  };
  node.take = (signed) => { node.broadcasts += 1; node.nonce = signed.content.nonce; node.created.push(signed); };
  node.fetch = async (url, options = {}) => {
    const name = options.body ? JSON.parse(options.body).params[0].message : 'storage-program';
    node.calls.push(name);
    await node.before?.(name);
    const created = node.hidden ? [] : node.created;
    if (!options.body) {
      const tx = created.find(({ content }) => String(url).endsWith(`/storage-program/${content.to}`));
      if (!tx) return node.hidden ? reply({ success: false }) : new Response('{"success":false,"errorCode":"NOT_FOUND"}', { status: 404, headers: { 'content-type': 'application/json' } });
      const { content: { from, to, data: [, op] }, hash } = tx;
      return reply({ success: true, data: op.data, owner: from, programName: op.programName, storageAddress: to, metadata: op.metadata, createdByTx: hash, interactionTxs: [hash] });
    }
    const { message, data } = JSON.parse(options.body).params[0], tx = created.find(({ hash }) => hash === data?.hash);
    const spend = node.readSpend?.({ message, data });
    if (spend) return reply({ result: 200, response: spend, require_reply: false, extra: null });
    if (node.searched && message === 'getTransactionStatus' && !tx) {
      return reply({ result: 404, response: { state: 'unknown', checkedThroughBlock: node.head }, require_reply: false, extra: { reason: 'not_found' } });
    }
    if (node.searched && message === 'getTxByHash' && !tx) {
      return reply({ result: 404, response: null, require_reply: false, extra: { reason: 'not_found', checkedThroughBlock: node.head } });
    }
    const response = {
      getAddressNonce: () => node.nonce,
      getTransactionHistory: () => created.filter(tx => tx.content.from === data.address).slice(-10).reverse()
        .map(tx => ({ ...tx, status: node.status, blockNumber: 7 })),
      getLastBlockNumber: () => node.head,
      // A test that names a version, or does not choose the reviewed build, keeps the answer of 1.0.0-rc.33 without l2psSettlement.
      getNetworkInfo: () => (node.reviewed && node.version === undefined ? rc35NetworkInfo({ currentHeight: node.head }) : { nodeVersion: { version: node.version ?? '1.0.0-rc.33' },
        forks: { l2psGate: { activated: true, activationHeight: 0 }, referenceBlockRoom10: { activated: true }, osDenomination: { activationHeight: 0, activated: true, currentHeight: 9 }, signatureDomain: { activationHeight: null, activated: false, currentHeight: 9 } } }),
      searchStoragePrograms: () => (node.indexed ? created : []).filter(({ content }) => content.data[1].programName === data.query).map(({ content }) => ({ storageAddress: content.to, programName: content.data[1].programName })),
      getTransactionStatus: () => (tx ? { state: 'included', blockNumber: 7 } : { state: 'unknown' }),
      getTxByHash: () => (tx ? { ...tx, status: node.status, blockNumber: 7 } : null),
      getBlockByNumber: () => (data.blockNumber === 0 ? { number: 0, status: 'confirmed', hash: node.chainIdentity ?? IDENTITY, content: {} } : { number: data.blockNumber, status: 'confirmed', hash: blockHash(data.blockNumber),
        content: { previousHash: blockHash(data.blockNumber - 1), timestamp: BLOCK_SECONDS, ordered_transactions: node.listed && data.blockNumber === 7 ? created.map(({ hash }) => hash) : [] }, validation_data: { TEST: 'single-node-observation', chainIdentity: node.chainIdentity ?? IDENTITY } }),
    }[message];
    if (!response) throw new Error(`TEST unexpected node call ${message}`);
    return reply({ result: 200, response: response(), require_reply: false, extra: null });
  };
  return node;
}
