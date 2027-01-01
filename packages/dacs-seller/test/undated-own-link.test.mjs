import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { domainLinkNotices } from '@kynesyslabs/dacs';
import { domainLinks } from '../src/cli/status.mjs';
import { link, record, time, world } from './helpers/seller-checks-world.mjs';

test('a chosen link without a date is named to the seller, also in status and after a restart, until it is linked again', async t => {
  const path = mkdtempSync(join(tmpdir(), 'undated-link-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const file = () => JSON.parse(readFileSync(join(path, 'domain-links.json'), 'utf8'));
  async function start(links) {
    const w = world(path, { provider: { readIdentity: async () => record(links) } });
    try {
      await w.wire.recover();
      await w.work.drain();
      return { log: w.log, shown: w.state.provider.ownCredentialClaims().map(claim => claim.ref) };
    } finally { await w.close(); }
  }
  const { recordedAt, ...undated } = link(time, 'two.example');
  const notice = domainLinkNotices([{ host: 'two.example', recordedAt: null }], time);
  assert.equal(notice.length, 1);
  // three.example and four.example are chosen too, but the account has no such link, so nothing is said about them.
  for (let restart = 0; restart < 2; restart++) {
    const { log, shown } = await start([link(time), undated]);
    assert.deepEqual(log, notice);
    assert.deepEqual(shown, ['domain:one.example']);
    assert.deepEqual(file(), [{ host: 'one.example', recordedAt: time }, { host: 'two.example', recordedAt: null }]);
    assert.deepEqual((await domainLinks(path, {}, time)).map(({ host, date, notice }) => [host, date, notice]),
      [['one.example', new Date(time).toISOString().slice(0, 10), undefined], ['two.example', 'unknown', notice[0]]]);
  }
  const again = await start([link(time), undated, link(recordedAt, 'two.example')]);
  assert.deepEqual(again.log, []);
  assert.deepEqual(again.shown, ['domain:one.example', 'domain:two.example']);
});
