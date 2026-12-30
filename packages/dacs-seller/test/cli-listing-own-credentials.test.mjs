// `dacs-seller listing publish` with a chosen domain link that changes after the Listing CREATE was sent, through the real
// command over the client's scripted TP-1 node. The first run is a process that is killed right after its CREATE arrived.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { commandWorld, serveDomainLinks } from './helpers/listing-publish-command-world.mjs';

const { LISTING_ID, writeConfig } = await import('./helpers/listing-publish-world.mjs');
const { readListingPublication } = await import('../src/cli/listing-publication-record.mjs');

const commandChild = fileURLToPath(new URL('./helpers/listing-publish-command-child.mjs', import.meta.url));
const link = (username, recordedAt, digit) => ({ username, recordedAt, sourceTransaction: { txHash: digit.repeat(64), blockNumber: 10 } });
const FIRST = [link('a.example.com', 1_700_000_000_000, '1'), link('b.example.com', 1_700_000_000_000, '2')];
const REF = 'domain:a.example.com';

for (const [change, links, refusal] of [
  ['the domain is linked again', [link('a.example.com', 1_750_000_000_000, '3'), FIRST[1]], 'listing_terms_differ_from_attempt'],
  ['the link is removed', [FIRST[1]], 'own_credential_not_found'],
  ['the account record cannot be read', null, 'own_credentials_unavailable'],
]) {
  test(`an unsigned Listing intent waits for its exact claims when ${change}`, async (t) => {
    const { dataDirectory, config } = await commandWorld(t);
    writeConfig(dataDirectory, { ...config, ownCredentials: [REF] });
    await assert.rejects(promisify(execFile)(process.execPath,
      [commandChild, 'kill', dataDirectory, JSON.stringify({ at: 'presentation', links: FIRST })]), { signal: 'SIGKILL' });
    const path = join(dataDirectory, 'listing', LISTING_ID, '1-intent.json');
    const saved = () => [readFileSync(path), statSync(path, { bigint: true }).ctimeNs];
    const before = saved(), stages = () => readListingPublication(dataDirectory, LISTING_ID);
    const [intent] = await stages();
    const w = await commandWorld(t, { dataDirectory }), served = serveDomainLinks(w.node, links);
    await assert.rejects(w.run(), { code: refusal });
    assert.equal(served.reads, 1);
    assert.deepEqual(saved(), before);
    assert.deepEqual(await stages(), [intent]);
    const counts = () => [w.keySignatures.presentation, w.keySignatures.listing, w.signatures.length, w.node.broadcasts.length];
    assert.deepEqual(counts(), [0, 0, 0, 0]);

    served.links = FIRST;
    await w.run();
    assert.equal(served.reads, 2);
    assert.deepEqual(saved(), before);
    assert.deepEqual((await stages()).at(-1).listing.seller.identity.claims, intent.unsignedIdentityBundle.claims);
    assert.deepEqual(counts(), [1, 1, 1, 1]);
    await w.run();
    assert.equal(served.reads, 2);
    assert.deepEqual(counts(), [1, 1, 1, 1]);
  });

  test(`a sent Listing CREATE and a published Listing keep their claims when ${change}`, async (t) => {
    const { dataDirectory, config } = await commandWorld(t);
    const choose = (ownCredentials) => writeConfig(dataDirectory, { ...config, ownCredentials });
    choose([REF]);
    await assert.rejects(promisify(execFile)(process.execPath,
      [commandChild, 'kill', dataDirectory, JSON.stringify({ at: 'broadcast-applied', links: FIRST })]), { signal: 'SIGKILL' });
    const stages = () => readListingPublication(dataDirectory, LISTING_ID);
    const [intent] = await stages();
    assert.equal(intent.unsignedIdentityBundle.claims[1].metadata.demosGcrDomain.recordedAt, FIRST[0].recordedAt);

    const w = await commandWorld(t, { dataDirectory }), served = serveDomainLinks(w.node, links);
    assert.deepEqual([w.node.confirms.length, w.node.broadcasts.length], [1, 1]);
    const [sent] = structuredClone(w.node.broadcasts);
    // Another choice is refused before and after the publication, and nothing is read, signed or sent for it.
    const refusesOthers = async (code) => {
      for (const others of [['domain:b.example.com'], [REF, 'domain:b.example.com'], []]) {
        choose(others);
        await assert.rejects(w.run(), { code }, JSON.stringify(others));
      }
      choose([REF]);
    };
    await refusesOthers('listing_terms_differ_from_attempt');
    const report = await w.run();
    assert.match(report, /^listing: /);
    const published = (await stages()).at(-1);
    assert.equal(published.stage, 5);
    assert.deepEqual(published.listing.seller.identity.claims, intent.unsignedIdentityBundle.claims);

    assert.equal(await w.run(), report);
    await refusesOthers('listing_already_published');
    assert.deepEqual((await stages()).at(-1), published);
    assert.deepEqual(w.node.broadcasts, [sent]);
    assert.equal(w.node.confirms.length, 1);
    assert.deepEqual({ reads: served.reads, creates: w.signatures.length, presentation: w.keySignatures.presentation, listing: w.keySignatures.listing },
      { reads: 0, creates: 0, presentation: 0, listing: 0 });
  });
}
