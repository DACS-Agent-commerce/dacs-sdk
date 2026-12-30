import test from 'node:test';
import { wholeRestart } from './whole-restart-child.mjs';

test('12 two-sided buyer reopens a saved challenge answer without asking for another', t =>
  wholeRestart(t, 'counterparty', '12'));
