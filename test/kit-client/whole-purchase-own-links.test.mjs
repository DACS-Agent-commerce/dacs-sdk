import test from 'node:test';
import { completion, runCase } from './whole-purchase-case.mjs';

test('11 seller refreshes just the selected domain on restart without republishing', t =>
  runCase(t, 'counterparty', 'restart-links', '11 own links', '12 restart'));

test('11 ordinary order needs no link even when the seller account lists domains', t =>
  runCase(t, 'ordinary', 'own-links', '11 own links', ...completion));

test('11 a chosen extra seller claim does not prevent a two-sided purchase', t =>
  runCase(t, 'counterparty', 'own-links', '11 own links', '17 session', '22 buyer decides', ...completion));
