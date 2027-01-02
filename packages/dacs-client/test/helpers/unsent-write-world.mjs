// Unshipped test helper: the native transport over a real journal and the shared node that enforces the reference-block rule
// (test/helpers/reference-block-node.mjs). The wallet's payments sign a reference block. No network, chain or funds.
import { createHash } from 'node:crypto';
import { createReferenceBlockNode } from '../../../../test/helpers/reference-block-node.mjs';
import { bindFixture } from '../fixtures/tp1-authority-reader.mjs';
import { IDENTITY, nativeWorld } from './native-effect-world.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');

/**
 * `nativeWorld` with the Agreement transport over the rule-enforcing node `chain`, whose head is at 100. `payment(nonce)` signs one transfer
 * under the node's head, `read(tx, extra)` reads it back, and `rows()` lists the retained native rows as `[key, value]`. The node takes a
 * broadcast without putting it in a block, so a test decides what lands.
 */
export async function unsentWriteWorld(t, { chain: options = {}, transport = {}, open: opening = {} } = {}) {
  const w = nativeWorld(t, { bound: await bindFixture(), agreement: true });
  const signHex = text => `0x${w.signedTransfer(1, '1', () => text).signature.data}`;
  const chain = createReferenceBlockNode({ reviewed: true, head: 100, notFoundMode: '404', address: w.address, signHex, ...options });
  chain.onBroadcast = () => 'held';
  chain.reply = (message, data) => (message === 'getBlockByNumber' && data.blockNumber === 0
    ? { result: 200, response: { number: 0, status: 'confirmed', hash: IDENTITY, content: { ordered_transactions: [] } }, require_reply: false, extra: null } : undefined);
  const fixed = { fetchImpl: chain.fetchImpl, ...transport };
  w.open({}, { ...fixed, ...opening });
  const restart = w.restart;
  return Object.assign(w, { chain,
    restart: extra => restart({}, { ...fixed, ...extra }),
    async payment(nonce, block = chain.head) {
      const { content } = w.signedTransfer(nonce);
      content.reference_block = block;
      const hash = sha(JSON.stringify(content));
      return { content, signature: { type: 'ed25519', data: await w.signRpc(hash) }, hash, status: '', blockNumber: null };
    },
    read: (tx, extra = {}) => w.transport().binding({ phase: 'readback', address: w.address, hash: tx.hash, ...extra }),
    rows: async () => (await w.journalEntries()).filter(([key]) => key.startsWith('devnet/native-')),
  });
}

/** The answer of a readback, or the code of its refusal. */
export const outcome = promise => promise.then(answer => answer, error => error.code);
