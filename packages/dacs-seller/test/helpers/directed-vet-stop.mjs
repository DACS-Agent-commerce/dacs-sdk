import { readFileSync } from 'node:fs';
import { contextWireWorld, directed } from './context-wire-world.mjs';

const { resume, req } = JSON.parse(readFileSync(0, 'utf8'));
const w = await contextWireWorld({ after() {} }, { resume });
const stop = () => process.kill(process.pid, 'SIGKILL');
switch (process.argv[2]) {
  case 'decision': {
    const result = await directed(w, stop, () => { throw new Error('unexpected save'); })(req);
    throw new Error(result.text);
  }
  case 'attempt': w.behaviour.admit = stop; break;
  case 'intent': {
    const lease = await w.admission.jobEffectMutex(req.body.scope.jobId).acquire();
    const finished = w.post(req).then((answer) => { throw new Error(answer.text); });
    try {
      while (!w.rowOf()) await Promise.race([finished, new Promise((resolve) => setImmediate(resolve))]);
      stop();
    } finally { lease.release(); }
    break;
  }
  case 'hold': w.behaviour.policyReserve = stop; break;
  case 'acceptance': w.behaviour.beforeReserve = stop; break;
  case 'reservation': w.behaviour.beforeWork = stop; break;
  case 'completion': break;
  default: throw new Error('unknown admission step');
}
const answer = await w.post(req);
if (process.argv[2] === 'completion' && answer.status === 200) stop();
throw new Error(answer.text);
