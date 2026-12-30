import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { register } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

register('../../../test/kit-client/seller-release-fixture.mjs', import.meta.url, { data: { omit: 'complete' } });
const { world, jobId } = await import('./helpers/seller-checks-world.mjs');
const { createProvenChain } = await import('../../../test/kit-client/proven-chain.mjs');
const { checkedBlocks, createDemosSource, provePayment, startFor, storageLimits, stored } = await import('@kynesyslabs/dacs/evidence');
const { advanceStart } = await import('../../../dist/substrate/evidence/start.js');

test('seller host checks the active result in listed and a failed order does not block the next job', async t => {
  const local = mkdtempSync(join(tmpdir(), 'payment-host-'));
  t.after(() => rmSync(local, { recursive: true, force: true }));
  const net = createProvenChain({ commitResults: true });
  const chain = { genesisHash: net.genesisHash };
  const start = startFor(chain, net.signing, null);
  const headers = await checkedBlocks({ blocks: net.blocks, validatorLists: [net.validatorRows], refreshBlocks: [] }, start);
  assert.ok(Array.isArray(headers));
  const proofStart = advanceStart(start, headers);
  const tx = byte => ({ hash: byte.repeat(64), content: { type: 'native', data: ['native', {}] } });
  const bad = tx('1'), good = tx('2');
  const first = net.appendFailedTx(bad), second = net.appendTx(good);
  const calls = [];
  let unavailable;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { message, data } = JSON.parse(body).params[0];
    calls.push(message);
    const answer = net.handleNodeCall(message, data);
    if (message === 'getTransactionProof' && unavailable) {
      answer.result = unavailable;
      answer.response = { error: unavailable === 409 ? 'not_yet_committed' : 'no_result_commitment' };
    }
    res.writeHead(answer.result).end(JSON.stringify(answer));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  for (const finalResultFrom of [first, first, second + 1, 'not-active']) {
    const nodeSource = createDemosSource({ node: 'http://127.0.0.1:' + server.address().port, limits: storageLimits(0) });
    const host = world(local, { parts: { stored, provePayment }, provider: { chain, nodeSource, recordProof: {
      finalResultFrom, maxFutureSkewMs: 0, clock: () => ({ evaluatedAtMs: Date.now(), clockUncertaintyMs: 0 }),
      readTransaction: assert.fail, journalFor: assert.fail,
    } } });
    try {
      const read = async (txHash, blockNumber, id) => {
        calls.length = 0;
        return host.wire.agent.listed({ jobId: id, txHash, blockNumber, proofStart, onReached: assert.fail });
      };
      const active = finalResultFrom === first;
      assert.equal(await read(bad.hash, first, jobId), !active, 'a listed failed payment must wait at activation');
      const expected = ['getBlockSegment', 'getValidatorSet', ...(active ? ['getTransactionProof'] : [])];
      assert.deepEqual(calls, expected);
      for (unavailable of [404, 409, null, null]) {
        assert.equal(await read(good.hash, second, '01ARZ3NDEKTSV4RRFFQ69G5FAW'), !active || !unavailable);
        assert.deepEqual(calls, expected);
      }
    } finally { await host.close(); }
  }
});
