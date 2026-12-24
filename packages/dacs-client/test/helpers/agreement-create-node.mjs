// The scripted node of agreementCreateWorld, also given to the second process of agreement-create-child.mjs.
export const IDENTITY = 'f'.repeat(64), BLOCK_SECONDS = 1_790_000_000;
const reply = (body) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });

// A node holding the buyer's account nonce and the CREATEs it took, each included in block 7. `hidden` leaves them unreadable, `status` is
// the one it reports for them, `listed` whether its block lists them and `indexed` whether its name index does. `calls` names every read, and `before(name)` runs ahead of each.
export function scriptedNode() {
  const node = { nonce: 6, created: [], broadcasts: 0, hidden: false, status: 'confirmed', listed: true, indexed: true, calls: [], before: undefined };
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
    const response = {
      getAddressNonce: () => node.nonce,
      getNetworkInfo: () => ({ forks: { osDenomination: { activationHeight: 0, activated: true, currentHeight: 9 }, signatureDomain: { activationHeight: null, activated: false, currentHeight: 9 } } }),
      searchStoragePrograms: () => (node.indexed ? created : []).filter(({ content }) => content.data[1].programName === data.query).map(({ content }) => ({ storageAddress: content.to, programName: content.data[1].programName })),
      getTransactionStatus: () => (tx ? { state: 'included', blockNumber: 7 } : { state: 'unknown' }),
      getTxByHash: () => (tx ? { ...tx, status: node.status, blockNumber: 7 } : null),
      getBlockByNumber: () => (data.blockNumber === 0 ? { number: 0, status: 'confirmed', hash: IDENTITY, content: {} } : { number: 7, status: 'confirmed', hash: 'b'.repeat(64),
        content: { timestamp: BLOCK_SECONDS, ordered_transactions: node.listed ? created.map(({ hash }) => hash) : [] }, validation_data: { TEST: 'single-node-observation', chainIdentity: IDENTITY } }),
    }[message];
    if (!response) throw new Error(`TEST unexpected node call ${message}`);
    return reply({ result: 200, response: response(), require_reply: false, extra: null });
  };
  return node;
}
