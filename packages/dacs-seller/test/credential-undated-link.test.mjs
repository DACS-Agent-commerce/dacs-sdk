import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { day, link, record, time, world } from './helpers/seller-checks-world.mjs';

test('CRED.read 17/33: report an undated chosen link without publishing it, until a dated relink', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const dir = mkdtempSync(join(tmpdir(), 'credential-domain-'));
  const saved = () => JSON.parse(readFileSync(join(dir, 'domain-links.json'), 'utf8'));
  const warn = "This program couldn't read when one.example was linked. A buyer who asks for a domain may refuse a link without a date.";
  const undated = { username: 'one.example', sourceTransaction: link(time).sourceTransaction };
  let input = record([undated, { ...undated, username: 'unticked.example' }]);
  try {
    for (const restart of [false, true]) {
      const host = world(dir, { provider: { readIdentity: async () => input } });
      try {
        await host.wire.recover();
        await host.work.drain();
        const tick = async () => {
          host.log.length = 0;
          host.state.now += day;
          t.mock.timers.tick(day);
          await host.work.drain();
        };
        for (let n = 0; n < 2; n++) {
          if (n) await tick();
          assert.deepEqual(host.state.provider.ownCredentialClaims(), []);
          assert.deepEqual(saved(), [{ host: 'one.example', recordedAt: null }]);
          assert.deepEqual(host.log, [warn]);
        }
        if (restart) {
          input = record([link(time)]);
          await tick();
          assert.deepEqual(host.log, []);
          assert.deepEqual(saved(), [{ host: 'one.example', recordedAt: time }]);
          assert.deepEqual(host.state.provider.ownCredentialClaims().map(c => c.ref), ['domain:one.example']);
        }
      } finally { await host.close(); }
    }
  } finally { rmSync(dir, { force: true, recursive: true }); }
});

test('CRED.read 17: select one of a domain and two accounts for the next presentation', async () => {
  const { ownCredentialClaims } = await import('@kynesyslabs/dacs');
  const account = 'a'.repeat(64);
  const source = record([link(time, 'One.Example')]);
  source.response.web2.twitter = [{ username: 'alice', userId: '1' }];
  source.response.web2.github = [{ username: 'alice-dev', userId: '2' }];
  const select = ref => ownCredentialClaims({ account, record: source, chosen: [ref] });
  assert.deepEqual(select('cci-web2:twitter:alice'), [{ ref: 'cci-web2:twitter:alice' }]);
  assert.deepEqual(select('domain:one.example').map(c => [c.ref, c.verifiedBy]), [['domain:one.example', undefined]]);
  assert.deepEqual(select('web2:domain:One.Example'), []);
});
