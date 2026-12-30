import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createDemosSource, provePayment, storageLimits } from '@kynesyslabs/dacs/evidence';
import { createProvenChain } from './proven-chain.mjs';

// The observer always reports inclusion. Only the child and its result proof vary.
export async function paymentResults(t, hash) {
  const calls = [];
  const chains = {};
  for (const failed of [false, true]) {
    const chain = createProvenChain({ startHeight: 5, commitResults: true });
    const tx = { hash, content: { type: 'native', data: ['native', {}] } };
    assert.equal(chain.appendTransactions([tx], { failed }), 7);
    chains[failed] = chain;
  }
  const state = { answer: 'failed', calls, from: 7 };
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    const { message, data } = JSON.parse(body).params[0];
    calls.push(message);
    const reply = chains[state.answer === 'failed'].handleNodeCall(message, data);
    if (message === 'getTransactionProof' && typeof state.answer === 'number') {
      reply.result = state.answer;
      reply.response = { error: state.answer === 404 ? 'no_result_commitment' : 'not_yet_committed' };
    }
    res.writeHead(reply.result).end(JSON.stringify(reply));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const source = createDemosSource({ node: 'http://127.0.0.1:' + server.address().port, limits: storageLimits(0) });
  const { genesisHash, startBlock: checkpoint, signing } = chains.false;
  const start = { chain: { genesisHash }, checkpoint, signing };
  const response = async question => {
    const answer = await source.fetch(question);
    assert.ok(answer.complete);
    return JSON.parse(Buffer.from(answer.replies[0].bytes).toString()).response;
  };
  state.checks = {
    get finalResultFrom() { return state.from; },
    async provePayment({ txHash, blockNumber }) {
      return provePayment({ txHash, blockNumber, start, async read(from, count) {
        const { headers } = await response({ ask: 'blocks', from, count });
        const { validators } = await response({ ask: 'validators', height: from + 1 });
        return { blocks: headers, validatorLists: [validators], refreshBlocks: [] };
      }, ...(blockNumber >= state.from && { result: { source } }) });
    },
    async listed(input) {
      return (await this.provePayment(input)).state === 'listed';
    },
  };
  return state;
}
