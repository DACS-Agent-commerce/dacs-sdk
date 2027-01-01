import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
for (const path of ['src/wallet/buyer-record-create.mjs', 'src/dacs/seller-replies.mjs']) {
  test(`the buyer package includes its internal dependency ${path}`, () => {
    assert.ok(manifest.files.includes(path));
    assert.equal(Object.values(manifest.exports).includes('./' + path), false);
  });
}
