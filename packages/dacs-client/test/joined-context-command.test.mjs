import assert from 'node:assert/strict';
import test from 'node:test';
import { DACS_SELLER_HTTP_PATHS as paths } from '@kynesyslabs/dacs/wire';
import { privateModule } from '../../dacs-seller/test/helpers/private-module.mjs';
import { SELLER_REQUEST_POLICY } from '../src/dacs/seller-http.mjs';

// Keep the production route selection and retry loop. Control the seller and the check port.
const { command } = await privateModule(new URL('../src/dacs/protocol-purchases.mjs', import.meta.url), [], source => source + `
  export function command(pipe, twoSided, admitCommand, runCommand, reaskWait) {
    const contextAskEnd = () => Infinity;
    ${source.match(/ {2}const joined = operation => \{[\s\S]*?\n {2}\};/)[0]}
    ${source.slice(source.indexOf('  async function contextCommand('), source.indexOf('  // What is left of the wait'))}
    return contextCommand;
  }
`);

function fixture(joined, route = paths.context) {
  const events = [], body = { saved: 'bytes' };
  let operation = { terms: { protocol: joined ? { partyCheck: 'two-sided' } : {} }, state: { protocol: {} } };
  const pipe = { holder: { get: () => operation } };
  const admit = (p, path, payload, { patch, members }) => {
    assert.equal(p, pipe);
    events.push(['save', path, members?.reaskOf]);
    operation = { ...operation, state: { protocol: patch('saved-id', body) } };
  };
  let attempts = 0;
  const run = async (p, id, timeout) => {
    assert.equal(p, pipe);
    const limit = SELLER_REQUEST_POLICY[route].timeoutMs;
    assert.ok(timeout > 0 && timeout <= limit);
    if (!attempts) assert.equal(timeout, limit);
    events.push(['ask', id]);
    if (++attempts === 1) throw Object.assign(new Error('undecided'), { code: 'seller_command_answer_invalid' });
    return body;
  };
  const request = (vet, prior) => command(pipe, vet, admit, run, () => 0)(pipe, route, prior);
  return { events, body, request, current: pipe.holder.get };
}

test('one two-sided check surrounds the admitted context command and its undecided retry', async () => {
  const { events, body, request, current } = fixture(true);
  const vet = { async context(operation, ask) {
    assert.equal(operation, current());
    assert.equal(operation.state.protocol.contextAcceptance.body, body);
    events.push('check');
    const result = await ask();
    events.push('done');
    return result;
  } };
  assert.equal(await request(vet, 'prior'), body);
  assert.deepEqual(events, [['save', paths.context, 'prior'], 'check', ['ask', 'saved-id'], ['ask', 'saved-id'], 'done']);
});

test('a refused two-sided context never starts the seller command, even from a saved ID', async () => {
  const { events, request } = fixture(true);
  await assert.rejects(request(null), { code: 'two_sided_check_off' });
  await assert.rejects(request({ context() { throw new Error('purchase_not_open'); } }), /purchase_not_open/);
  assert.deepEqual(events, [['save', paths.context, undefined]]);
});

test('ordinary context and the joined challenge retain the original calls, writes and answer', async () => {
  for (const [joined, route] of [[false, paths.context], [true, paths.contextChallenge]]) {
    const { events, request, body } = fixture(joined, route);
    assert.equal(await request(null), body);
    assert.deepEqual(events, [['save', route, undefined], ['ask', 'saved-id'], ['ask', 'saved-id']]);
  }
});
