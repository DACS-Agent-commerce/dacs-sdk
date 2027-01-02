import test from 'node:test';
import { walk } from './price-talk-command-run.mjs';

test('a closed program goes on with the talk, and after both have signed another one pays once', t => walk(t, 'command'));
