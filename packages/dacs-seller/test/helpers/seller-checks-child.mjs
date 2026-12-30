import { block, jobId, link, pass, record, savedBlock, time, txHash, world } from './seller-checks-world.mjs';

const [directory, action] = process.argv.slice(2);
process.on('message', () => {});
const saved = value => new Promise(() => process.send(value));
const { state, db, wire, route, addBuyer, work } = world(directory, { parts: {
  catchUp: async ({ start, save }) => {
    const height = start.checkpoint?.height ?? 0;
    await save(savedBlock(height + 720));
    if (action === 'walk') await saved({ height, refresh: start.refreshBlocks });
  },
  provePayment: async ({ start, blockNumber, onReached }) => {
    const height = start.checkpoint.height;
    if (action === 'progress') {
      onReached(savedBlock(10_300));
      await saved(height);
    }
    return { state: 'listed', block: block(blockNumber), txHash };
  },
} });
if (action === 'walk') await wire.recover();
if (action === 'pass') {
  db.transaction(() => route.credentials.save({ keep: [pass], drop: [] }))();
  await saved('pass');
}
if (action === 'links') {
  state.record = record([link(time)]);
  await wire.recover();
  await work.drain();
  await saved('links');
}
if (action === 'commit') {
  addBuyer();
  db.exec('CREATE TABLE claims (id TEXT PRIMARY KEY, commitment TEXT, reached TEXT)');
  const start = wire.agent.commitmentStart(jobId);
  db.prepare('INSERT INTO claims VALUES (?, ?, NULL)').run(jobId, JSON.stringify({ jobId, proofStart: start }));
  await saved(start.height);
}
if (action === 'progress') {
  const row = db.prepare('SELECT commitment FROM claims').get();
  const { proofStart } = JSON.parse(row.commitment);
  await wire.agent.listed({ jobId, txHash, blockNumber: 10_301, proofStart,
    onReached: reached => db.prepare('UPDATE claims SET reached = ? WHERE id = ?').run(JSON.stringify(reached), jobId) });
}
