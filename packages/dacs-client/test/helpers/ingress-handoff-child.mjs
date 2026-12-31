import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { answeredHandoffEntry, delegatedCommandBody, pendingHandoffEntry, savedAnswer } from '../../src/dacs/delegated-commands.mjs';

const row = process.argv[2];
const { protocol, request, answer, txHash, operation } = JSON.parse(readFileSync(0));
function save(entry) {
  writeFileSync(row, JSON.stringify(entry), { flush: true });
  process.kill(process.pid, 'SIGKILL');
}

if (!existsSync(row)) {
  const body = delegatedCommandBody(protocol, request.requestId, DACS_SELLER_HTTP_PATHS.payments, { txHash });
  save(pendingHandoffEntry(protocol, body));
}
const saved = JSON.parse(readFileSync(row));
if (saved.stage === 'pending') {
  writeFileSync(row + '.sent', saved.bodyB64, { flag: 'wx' });
  save(answeredHandoffEntry(saved, request, Buffer.from(JSON.stringify({ request, result: { answer } })), 409, operation));
}
try { savedAnswer(saved, operation); } catch ({ code, message, details }) { process.stdout.write(JSON.stringify({ code, message, details })); }
