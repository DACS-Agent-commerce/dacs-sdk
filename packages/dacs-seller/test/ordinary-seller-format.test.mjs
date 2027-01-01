import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertKitDataFormat } from '../src/dacs/kit-data-format.mjs';
import { privateModule } from './helpers/private-module.mjs';

test('an ordinary format check answers nothing, leaves the marker unchanged and refuses a saved choice', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-ordinary-format-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(await assertKitDataFormat(dir), undefined);
  const marker = () => readFileSync(join(dir, readdirSync(dir)[0]), 'utf8');
  const before = marker();
  assert.equal(await assertKitDataFormat(dir, undefined, true), undefined);
  assert.equal(marker(), before);
  const directed = await privateModule(new URL('../src/dacs/kit-data-format.mjs', import.meta.url), [],
    source => source.replace("TP1_PROFILE_REVISION !== 'TP-1'", 'true'));
  assert.equal(await directed.assertKitDataFormat(dir, undefined, true), true);
  assert.equal(JSON.parse(marker()).commitOnSignature, true);
  for (const setting of [undefined, false, true]) {
    await assert.rejects(assertKitDataFormat(dir, undefined, setting), { code: 'kit_store_format_unsupported', reason: 'unknown-format' });
  }
});
