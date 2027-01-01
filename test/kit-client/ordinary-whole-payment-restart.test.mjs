import test from 'node:test';
import { wholeRestart } from './whole-restart-child.mjs';

test('36 ordinary purchase resumes a committed payment twice and delivers once', t =>
  wholeRestart(t, 'ordinary', '36'));
