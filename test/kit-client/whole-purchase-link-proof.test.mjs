import test from 'node:test';
import { runCase } from './whole-purchase-case.mjs';

test('21 buyer demanding domain proof refuses an unavailable check before saving or paying', t =>
  runCase(t, 'counterparty', 'link-proof', '11 own links', '21 link proof'));

test('21 a presented domain on a saved two-sided order cannot supply its own proof', t =>
  runCase(t, 'counterparty', 'saved-proof', '11 own links', '16 order terms', '21 link proof'));
