import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { talkedOrders, usePriceTalks } from './helpers/talked-order.mjs';

// The source keeps price talks off. Only this file's copy in memory turns them on.
usePriceTalks();
const { database: plainDatabase, generatedAt, terminal } = await import('./helpers/rfq-buyer.mjs');
const { accepted } = await import('./helpers/negotiation-agreement.mjs');
// Every order here is a talked one, with the kind, the party check and the host of the product.
const talk = await talkedOrders();
const database = (t, options) => plainDatabase(t, { ...options, talk });

test('Local adoption requires a safe second clock reading before saving the price', async t => {
  for (const second of [null, 1.5, String(generatedAt), Number.MAX_SAFE_INTEGER + 1]) {
    const w = database(t);
    const { host, job, run } = await terminal(w);
    let clocks = 0;
    host.clock = () => ++clocks === 1 ? generatedAt : second;
    assert.deepEqual(await run(), { ok: false, code: 'runtime' });
    assert.equal(clocks, 2);
    assert.ok(job.talk.purchase);
    assert.equal(w.read().terms.price, undefined);
    assert.equal(w.events().length, 0);
    const next = w.reopen('first');
    host.clock = () => generatedAt;
    assert.equal((await run(next)).ok, true);
    assert.equal(next.events().length, 1);
  }
});

test('A direct packet returned only for refusal cannot contribute to adoption', async () => {
  for (const enumerable of [true, false]) {
    const s = await accepted();
    await s.worker.run();
    const direct = s.host.directAgreement;
    let decoded = 0, used = 0;
    s.host.directAgreement = async (...args) => {
      const result = await direct(...args);
      if (args[2] !== 'decode') return result;
      decoded++;
      const packet = { ok: true, get value() { used++; return result.value; } };
      return Object.defineProperty(packet, 'refusalOnly', { enumerable, value: true });
    };
    assert.equal(await s.complete(), 'saved');
    await s.worker.status();
    assert.ok(decoded > 0);
    assert.equal(used, 0);
    assert.equal(s.facts.talk.closedAt, undefined);
    assert.equal(s.facts.talk.purchase, undefined);
  }
});

test('The rules opening uses one shared context hash and requires bare lowercase bundle hashes', async () => {
  const { rules } = JSON.parse(readFileSync(new URL('../../../test/fixtures/talkWire/examples.json', import.meta.url), 'utf8'));
  const { context, entry, buyerOpen, sellerOpen } = rules;
  const { jobId, listingRef, origin, nodeKey, l2psUid } = entry, relay = { origin, nodeKey, l2psUid };
  const hook = registerHooks({ resolve(specifier, parent, next) {
    if (specifier !== './talkRelay.js' || !parent.parentURL.endsWith('/talkEntry.js?rules')) return next(specifier, parent);
    const source = 'export { parseRelay } from ' + JSON.stringify(next(specifier, parent).url)
      + '; export const installedRelays = ' + JSON.stringify([{ relay }]);
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
  } });
  const { digest, scope } = await import('../../../dist/wire/talkEntry.js?rules').finally(() => hook.deregister());
  const expected = 'd08220cbdeb13d564cbe17eb3c73f05b78bd004e0be17019f9f761c0cccddd0f';
  assert.equal(digest(context), expected);
  for (const part of [rules, buyerOpen, sellerOpen]) assert.equal(part.contextHash, expected);
  const parties = structuredClone(context.parties);
  const keys = Object.fromEntries(parties.map(({ role, primaryClaim }) => [role, { algorithm: 'ed25519', publicKey: primaryClaim.split(':').at(-1) }]));
  const job = { jobId, listingRef, parties, keys, relay, timeoutSec: 300, lastTalkTime: entry.expiresAt };
  assert.ok(scope(job));
  for (const party of parties) {
    const hash = party.bundleHash;
    for (const invalid of ['sha256:' + hash, hash.toUpperCase()]) {
      party.bundleHash = invalid;
      assert.equal(scope(job), null);
      assert.equal(party.bundleHash, invalid);
    }
    party.bundleHash = hash;
  }
});
