import test from 'node:test';
import { wholeRestart } from './whole-restart-child.mjs';

// The buyer's process is ended by SIGKILL after the payment was saved and before the protocol step recorded it.
for (const [name, mode] of [['two-sided', 'counterparty'], ['ordinary', 'ordinary']]) {
  test(`36 ${name} purchase goes on in a new process after the paying one was killed`, t =>
    wholeRestart(t, mode, '36', 'killed'));
}
