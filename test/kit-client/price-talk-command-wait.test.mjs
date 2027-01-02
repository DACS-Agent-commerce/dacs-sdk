import test from 'node:test';
import { walk } from './price-talk-command-run.mjs';

test('a person who refuses the payment can still pay 35 minutes later, once', t => walk(t, 'command-wait'));
