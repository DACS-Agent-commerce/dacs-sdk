await import('../../../../test/wire/privateProfile.mjs');
const { checkpoint, deliver, world } = await import('./payment-proof-world.mjs');

const [path, stop, next] = process.argv.slice(2);
const cut = step => { if (step === stop) process.kill(process.pid, 'SIGKILL'); };
const w = world(null, path, cut);
if (next && stop === 'lane') w.prepareNext();
const id = next ? w.ops.findByKey('account', 'purchase', 'paid')?.id ?? w.seed()
  : w.db.prepare('SELECT id FROM operations').get()?.id ?? w.seed();
if (next && !['lane', 'event'].includes(stop)) await w.sendNext();
if (stop === 'progress') w.state.prove = () => ({ state: 'further', last: checkpoint(101, 'd'.repeat(64)) });
if (stop === 'race') {
  const prove = w.state.prove;
  w.state.prove = async args => {
    process.send('ready');
    await new Promise(resolve => process.once('message', resolve));
    return prove(args);
  };
}
if (stop === 'claim' || stop === 'delivery') {
  const operation = w.get(id);
  w.ops.record(id, 'broadcast_reported', { txHash: operation.state.protocol.transfer.txHash, source: 'portal' });
  w.ops.transition(id, 'settled_verified', 'settled_verified', { state: {
    protocol: { ...operation.state.protocol, stage: 'payment-observed', delivery: null },
  } });
  await deliver(w, id, cut);
} else await w.look(id);
cut('progress');
cut('event');
process.disconnect?.();
