import test from 'node:test';
import { wholeRestart } from './whole-restart-child.mjs';

test('12 ordinary buyer reopens the pending context and later recovers its verified payment', t =>
  wholeRestart(t, 'ordinary', '12'));
