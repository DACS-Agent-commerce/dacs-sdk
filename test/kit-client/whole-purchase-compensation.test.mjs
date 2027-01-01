import test from 'node:test';
import { completion, runCase } from './whole-purchase-case.mjs';

test('13 two-sided unpaid reservation releases once and stays released on restart', t =>
  runCase(t, 'counterparty', 'compensate-only', '13 compensation', '17 session'));

for (const mode of ['ordinary', 'counterparty']) {
  test(`13 ${mode} seller compensates an unpaid admission and fulfils the next purchase after a domain change`, t =>
    runCase(t, mode, 'compensate', '11 own links', '13 compensation', '17 session', ...completion));
}
