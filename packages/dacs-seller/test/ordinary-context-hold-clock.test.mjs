import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createSellerContextAdmission } from '../src/devnet-demo/operator-approval.mjs';
import { PUBLIC_PROFILE, FIXTURE_PROFILE } from './helpers/wire-authority-fixture.mjs';

test('hold replay requires a valid time, for an ordinary order as for a two-sided one', async t => {
  for (const directed of [false, true]) {
    const dir = mkdtempSync(join(tmpdir(), 'TEST-hold-clock-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    let time = 1793102400000;
    const transportStore = { contextHoldState: () => 'live', challenges: { purchaseProfile: () => directed ? FIXTURE_PROFILE : PUBLIC_PROFILE } };
    const api = createSellerContextAdmission({ evidencePath: join(dir, 'ledger'), transportStore, now: () => time });
    const row = { jobId: '01M5YKPJG0248H248H248H248H', effect: 'c'.repeat(64), hold: 'hold', writes: 1 };
    assert.equal(await api.reserve(row), null);
    time = NaN;
    await assert.rejects(api.reserve(row), { name: 'RangeError', message: 'context hold time must be a nonnegative safe integer' });
    time = 1793102400000;
    assert.equal(await api.reserve(row), null, 'the saved hold answers again once the time is valid');
  }
});
