import test from 'node:test';
import { runCase } from './whole-purchase-case.mjs';

test('13 phase 0 profile without a private opening releases its allocation across restart', t =>
  runCase(t, 'ordinary', 'compensate-only', '13 compensation', '17 session'));

test('21 copying a later purchase’s link answer into an earlier job supplies no proof', t =>
  runCase(t, 'counterparty', 'neighbour-proof', '11 own links', '16 order terms', '21 link proof'));
