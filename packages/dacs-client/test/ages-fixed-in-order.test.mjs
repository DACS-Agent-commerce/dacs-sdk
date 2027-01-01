// CRED.read 32: the age setting is taken once, when the order is made.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ageLimits, readAgeSetting } from '@kynesyslabs/dacs';
import { createAgeSettingStore } from '../src/host/age-setting-store.mjs';
import { accountId, now, reopen, world } from './helpers/unpaid-world.mjs';
import { job, second, seller, join } from './helpers/two-sided-orders.mjs';

const limits = setting => ageLimits(readAgeSetting(setting).value);

test('a changed age setting leaves an open order as it was, also after a restart, and counts for the next order', async t => {
  const w = world(t), { list, prepare } = await join(w);
  list.add(seller, now());
  const ages = createAgeSettingStore({ db: w.db, accountId });
  assert.equal(ages.save({ all: 30 }, now()).ok, true);
  const order = await prepare(job);
  assert.deepEqual(order.terms.protocol.credentialLimits, limits({ all: 30 }));
  assert.notDeepEqual(limits({ all: 30 }), limits({ all: 1 }));

  assert.equal(ages.save({ all: 1 }, now()).ok, true);
  const same = ({ ops }) => {
    const { terms, termsHash } = ops.get(accountId, order.id);
    assert.deepEqual([terms, termsHash], [order.terms, order.termsHash]);
  };
  same(w);
  const again = reopen(w.dir);
  t.after(() => { again.journal.close(); again.db.close(); });
  const { prepare: prepareAgain } = await join(again);
  same(again);
  const next = await prepareAgain(second);
  assert.deepEqual(next.terms.protocol.credentialLimits, limits({ all: 1 }));
  same(again);
});
