// `dacs-seller listing publish` with a chosen domain link that changes after the Listing CREATE was sent, through the real
// command over the client's scripted TP-1 node. The first run is a process that is killed right after its CREATE arrived.
import test from 'node:test';
import assert from 'node:assert/strict';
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

for (const [change, links] of [
  ['the domain is linked again', [link('a.example.com', 1_750_000_000_000, '3'), FIRST[1]]],
  ['the link is removed', [FIRST[1]]],
  ['the account record cannot be read', null],
]) {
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
    assert.deepEqual({ reads: served.reads, creates: w.signatures.length, presentation: w.keySignatures.presentation, listing: w.keySignatures.listing },
      { reads: 0, creates: 0, presentation: 0, listing: 0 });
  });
}
