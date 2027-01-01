import test from 'node:test';
import { completion, runCase } from './whole-purchase-case.mjs';

test('12 and 19 seller reuses its written Vet before the first poll, across an open question and a saved answer', t =>
  runCase(t, 'counterparty', 'seller-restart', '12 restart', '19 replies restart',
    '22 buyer decides', '23 agreement', ...completion));
