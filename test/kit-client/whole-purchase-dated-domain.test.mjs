import test from 'node:test';
import { runCase } from './whole-purchase-case.mjs';

test('21 seller proves the demanded buyer domain but cannot publish a presence-only decision', t =>
  runCase(t, 'counterparty', 'dated-domain', '16 order terms', '17 session', '21 link proof'));
