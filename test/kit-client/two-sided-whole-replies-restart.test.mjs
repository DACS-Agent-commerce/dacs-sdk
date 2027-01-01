import test from 'node:test';
import { wholeRestart } from './whole-restart-child.mjs';

test('19 restart the seller with a saved question, then its untaken answer, and finish the same order', t =>
  wholeRestart(t, 'counterparty', '19'));
