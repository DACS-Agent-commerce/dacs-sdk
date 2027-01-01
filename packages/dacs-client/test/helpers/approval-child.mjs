import { once } from 'node:events';
import { buffer } from 'node:stream/consumers';
import { connect, testBuyer } from './approval-world.mjs';

const [path, raw, stop] = process.argv.slice(2);
const input = JSON.parse(raw);
function checkpoint(name) {
  if (name === stop) process.kill(process.pid, 'SIGKILL');
}
const world = await connect(path, testBuyer(await buffer(process.stdin)), { checkpoint });
world.authority.state.gate = () => {
  if (world.claims(input.operationId).length) checkpoint('claim');
};
if (process.send) {
  process.send('ready');
  await once(process, 'message');
}
try {
  let code;
  try { await world.send(input); } catch (error) { code = error.code ?? error.message; }
  checkpoint('reported');
  if (process.send) process.send({ code: code ?? 'done', sends: world.sends.length, signatures: world.signed.length });
  else if (code) throw new Error(code);
} finally {
  world.db.close();
  process.disconnect?.();
}
