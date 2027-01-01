import assert from 'node:assert/strict';
import { once } from 'node:events';
import { writeSync } from 'node:fs';
import { mock } from 'node:test';
import * as evidence from '@kynesyslabs/dacs/evidence';
import { paymentProofChecks } from '../../src/host/payment-proof-checks.mjs';
import { world } from './payment-proof-world.mjs';
import { chain, fixtureVerifier, saved, signing, target, walk } from './payment-checkpoint-chain.mjs';

const [path, step, limit] = process.argv.slice(2);
const cut = point => { if (step === point) process.kill(process.pid, 'SIGKILL'); };
fixtureVerifier(mock);
const w = world(null, path, cut);
const reads = [];
let row = null;
const checks = paymentProofChecks({
  chain, signing, readCheckedBlock: () => row,
  async readWalk(_, from, count) {
    reads.push(from);
    if (step === 'race' && reads.length === 1) {
      process.send('ready');
      await once(process, 'message');
    }
    const end = Math.min(from + count - 1, Number(limit));
    if (from >= end) throw new Error('end of available blocks');
    return walk(from, end);
  },
}, evidence);
w.checks.proofStart = checks.proofStart;
w.state.prove = checks.provePayment;
w.state.height = target;
const service = w.service();
let id = w.db.prepare('SELECT id FROM operations').get()?.id;
if (!id) {
  await evidence.catchUp({
    start: evidence.startFor(chain, signing, saved(2876)),
    read: async from => ({ ...walk(from, 2877), reachedTip: true }),
    save: async start => { row = start; },
  });
  assert.deepEqual(row, saved(2877));
  id = w.approved('payment');
  assert.ok((await service.prepareHandoff(w.args(id))).payload);
  cut('start');
}
if (w.get(id).status === 'payment_handoff') w.seed({ handedOff: id });
const event = Number(limit) < target ? 'payment_look_up_reached' : 'payment_in_signed_block';
const before = w.event(id, event).length;
const exec = w.db.exec.bind(w.db);
w.db.exec = sql => {
  const result = exec(sql);
  if (step === 'save' && sql === 'COMMIT' && w.event(id, event).length > before) {
    writeSync(1, JSON.stringify(reads));
    cut('save');
  }
  return result;
};
const { verification } = await service.protocolRecheck(w.args(id));
process.stdout.write(JSON.stringify({
  reads, reached: w.stats.proofs[0]?.reached, verification, continuation: w.stats.continuation,
}));
process.disconnect?.();
