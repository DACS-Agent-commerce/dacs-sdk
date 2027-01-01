import test from 'node:test';
import { wholeRestart } from './whole-restart-child.mjs';

// The early fixture can prove the seller's record. A refusal at 22 is a
// failure here, even though it has its own diagnostic test in the old file.
test('36 two-sided purchase resumes a committed payment twice and delivers once', t =>
  wholeRestart(t, 'counterparty', '36'));
