import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { TOKEN_WINDOW_MS } from '../../scripts/testnet-buy/windows.mjs';

test('token reads and the purchase driver share the same 14-minute window', () => {
  assert.equal(TOKEN_WINDOW_MS, 14 * 60 * 1000);
  for (const file of ['buyer', 'steps']) {
    const source = readFileSync(new URL(`../../scripts/testnet-buy/${file}.mjs`, import.meta.url), 'utf8');
    assert.match(source, /import\s*\{[^}]*\bTOKEN_WINDOW_MS\b[^}]*\}\s*from '\.\/windows\.mjs'/);
    assert.doesNotMatch(source, /\bconst TOKEN_WINDOW_MS\s*=/);
  }
});

test('the result format and the late handoff message distinguish passive reads from buy recovery', async () => {
  const { formatTokenWindowElapsedMessage } = await import('../../scripts/testnet-buy/resume.mjs');
  const message = formatTokenWindowElapsedMessage({ status: 'payment_handoff' });
  assert.match(message, /passive command can no longer read/);
  assert.match(message, /Run buy .*same --state-dir/);
  const format = readFileSync(new URL('../../scripts/testnet-buy/result-record.mjs', import.meta.url), 'utf8');
  assert.match(format, /token_window_elapsed`, which can omit that action\. Passive readback has ended, but a\n \* matching buy can still resume/);
});
