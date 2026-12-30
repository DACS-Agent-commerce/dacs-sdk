import test from 'node:test';
import { completion, runCase } from './whole-purchase-case.mjs';

test('13 expiry releases an unpaid two-sided order once on both sides and preserves the next paid order across restart', t =>
  runCase(t, 'counterparty', 'expire-unpaid', '13 compensation', '17 session', ...completion, '12 restart'));
