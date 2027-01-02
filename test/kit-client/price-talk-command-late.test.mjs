import test from 'node:test';
import { walk } from './price-talk-command-run.mjs';

test('small limits stop a talk early; a talk whose time is over is ended without a payment', t => walk(t, 'command-late'));
