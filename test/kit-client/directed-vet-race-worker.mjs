import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { world } from './directed-vet-world.mjs';

const [path, action] = process.argv.slice(2);
const w = await world(path);
const operation = w.get();
const exec = w.db.exec.bind(w.db);
w.db.exec = sql => {
  if (sql === 'BEGIN IMMEDIATE') writeFileSync(path + '.waiting', '');
  return exec(sql);
};
exec('PRAGMA busy_timeout=10000');
if (action === 'close') w.state.list = [];
const go = once(process, 'message');
process.send('ready');
await go;
let code;
try {
  await w.joined.signature(operation, new Uint8Array(64).fill(1));
} catch (error) {
  code = error.code;
} finally {
  w.db.close();
}
process.send({ code, writes: w.state.writes });
process.disconnect();
