import { world } from '../helpers/two-sided-service.mjs';

const [path, id, point] = process.argv.slice(2);
const w = world(null, path, { reopen: true });
const exec = w.db.exec.bind(w.db);
w.db.exec = sql => {
  const close = sql === 'COMMIT' && w.ops.get('owner', id).status === 'cancelled';
  if (close && point === 'before') process.kill(process.pid, 'SIGKILL');
  exec(sql);
  if (close && point === 'after') process.kill(process.pid, 'SIGKILL');
};
await w.service.closeBeforePayment(w.requestFor(id));
throw new Error('missed close commit');
