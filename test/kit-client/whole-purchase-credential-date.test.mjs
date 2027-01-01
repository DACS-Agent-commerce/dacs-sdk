import test from 'node:test';
import { runCase } from './whole-purchase-case.mjs';

test('27 isolated admission with an unsigned decision checks the proven domain again at commitment after restart', t =>
  runCase(t, 'counterparty', 'dated-commitment', '17 session', '21 link proof', '27 credential date'));
