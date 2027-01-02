import test from 'node:test';
import { walk } from './price-talk-command-run.mjs';

test('price talk: one ordinary purchase with the person\'s own command, not closed once', t => walk(t, 'command-plain'));
