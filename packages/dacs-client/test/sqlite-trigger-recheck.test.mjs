import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { BUYER_TALKS } from '../src/dacs/negotiation-switch.mjs';
import { createSqlitePurchaseStore } from '../src/seams/purchase-store-not-wired.mjs';

for (const where of ['same transaction', 'second connection', 'TEMP']) {
  for (const replace of [false, true]) {
    test('talks off, retained INSERT after trigger ' + (replace ? 'replacement' : 'creation') + ' on ' + where, t => {
      assert.equal(BUYER_TALKS, false);
      const dir = mkdtempSync(join(tmpdir(), 'purchase-trigger-'));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const file = join(dir, 'orders.sqlite');
      const db = new DatabaseSync(file);
      t.after(() => db.close());
      db.exec('PRAGMA synchronous=EXTRA');
      db.exec('CREATE TABLE orders (id INTEGER PRIMARY KEY)');
      const writer = where === 'second connection' ? new DatabaseSync(file) : db;
      if (writer !== db) t.after(() => writer.close());
      const schema = where === 'TEMP' ? 'temp' : 'main';
      const create = 'CREATE ' + (schema === 'temp' ? 'TEMP ' : '') +
        'TRIGGER watch AFTER INSERT ON main.orders BEGIN SELECT ';
      if (replace) writer.exec(create + '1; END');
      let calls = 0;
      db.function('observe', () => { calls++; });
      const { transaction } = createSqlitePurchaseStore();
      const insert = db.prepare('INSERT INTO orders VALUES (?)');
      const prime = () => { insert.run(1); insert.run(2); };
      const change = () => {
        if (replace) writer.exec('DROP TRIGGER ' + schema + '.watch');
        writer.exec(create + 'observe(); END');
      };
      const check = () => assert.throws(() => insert.run(3), /SQL callbacks/);
      if (writer === db) {
        transaction(db, () => { prime(); change(); check(); });
      } else {
        transaction(db, prime);
        change();
        transaction(db, check);
      }
      assert.equal(calls, 0);
      assert.deepEqual(db.prepare('SELECT id FROM orders ORDER BY id').all().map(row => row.id), [1, 2]);
    });
  }
}
