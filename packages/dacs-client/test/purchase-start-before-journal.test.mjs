import assert from 'node:assert/strict';
import test from 'node:test';
import { PURCHASE_STATE_SCHEMA } from '../src/purchase-state-schema.mjs';
import { inspectLaterBuyer } from './helpers/later-buyer-start.mjs';
import { schema } from './helpers/purchase-host-schemas.mjs';
import { directory, edit, inspect, paths, refusal } from './helpers/purchase-start-files.mjs';

test('before journal creation TP-1 ignores plugin metadata but still requires empty buyer tables', t => {
  const dir = directory(t), [file] = paths(dir);
  edit(file, db => {
    db.exec(PURCHASE_STATE_SCHEMA);
    db.exec(schema('web'));
    db.exec("INSERT INTO meta VALUES ('version', '1')");
  });
  const begin = inspect('buyer', dir);
  edit(file, begin);
  assert.throws(() => inspectLaterBuyer(dir), refusal);
  edit(file, db => db.exec("INSERT INTO accounts VALUES ('id', 'issuer', 'subject', NULL, 'now')"));
  assert.throws(() => inspect('buyer', dir), refusal);
});
