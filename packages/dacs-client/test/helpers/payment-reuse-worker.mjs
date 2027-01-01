import assert from 'node:assert/strict';
import { createEphemeralWallet } from '../fixtures/wallet.mjs';
import { failedPayment, world } from './payment-proof-world.mjs';

const [path, stop, kind] = process.argv.slice(2);
const cut = step => { if (step === stop) process.kill(process.pid, 'SIGKILL'); };
const first = world(null, path, cut, '101', kind ? createEphemeralWallet() : undefined);
first.checks.finalResultFrom = 'not-active';
first.allowUnissuedCancel();
const service = first.service();
const id = first.approved('first');
cut('approved');
assert.ok((await service.prepareHandoff(first.args(id))).payload);
cut('issued');
if (kind) await failedPayment(first, id, cut, kind);
else assert.equal((await service.cancel({ accountId: 'account', operationId: id })).cancelled, true);
cut('cancelled');

const next = world(null, path, cut);
next.checks.finalResultFrom = 'not-active';
const second = next.approved('second');
cut('approved-again');
assert.ok((await next.service().prepareHandoff(next.args(second))).payload);
next.seed({ handedOff: second });
await next.look(second);
cut('event');
