// Which data-directory entries a backup copies: the classifier over the start's source-store inventory, called directly with
// relative paths. No backup runs, nothing is copied and no store is opened; the Listing stage names come from the real writer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

const { classifyDataDirectoryEntry } = await import('../src/cli/backup-allowlist.mjs');
const { START_SOURCE_STORE_INVENTORY } = await import('../src/cli/start-source-stores.mjs');
const { PARTY_VET_STORE_FILE } = await import('../src/cli/testnet-capabilities.mjs');
const { publishListingStage } = await import('../src/cli/listing-publication-record.mjs');
const { LISTING_ID, adoptedStageFields, publishedCreate, scriptedNode, sellerDataDirectory, signedListing } = await import('./helpers/listing-publish-world.mjs');

const HEX64 = '0123456789abcdef'.repeat(4);
const OP = 'fedcba9876543210'.repeat(4);
const copy = (kind, requirement) => ({ disposition: 'copy', kind, requirement });
const EXCLUDED = { disposition: 'excluded' };
const UNCLASSIFIED = { disposition: 'unclassified' };
const OPTIONAL_PLAIN = copy('plain', 'optional');

// One sample value for each placeholder the inventory's patterns use.
const SAMPLE = { lane: 'payments', '8-digit': '00000001', key: HEX64, op: OP, n: '3', listingId: LISTING_ID, 'known-stage': '1-intent',
  'safe-id': encodeURIComponent('job/1') };

// Every concrete path one inventory pattern names: each `{a,b}` alternative, with each `<name>` replaced by its sample.
function expand(pattern) {
  const group = /\{([^}]*)\}/.exec(pattern);
  if (group !== null) return group[1].split(',').flatMap((choice) => expand(pattern.replace(group[0], choice)));
  return [pattern.replace(/<([^>]+)>/g, (_, name) => {
    assert.ok(Object.hasOwn(SAMPLE, name), `the test has a sample for <${name}>`);
    return SAMPLE[name];
  })];
}

const classifies = (paths, expected) => {
  for (const path of paths) assert.deepEqual(classifyDataDirectoryEntry(path), expected, path);
};

// The resume proof ledger's rows: a start creates them, and a backup leaves them out.
const isResumeProofLedger = (path) => path.startsWith('resume-proofs/');

test('backup classifier derives its methods and requirements from the start inventory', () => {
  for (const { path, kind, requirement } of START_SOURCE_STORE_INVENTORY.filter((row) => !isResumeProofLedger(row.path))) {
    classifies(expand(path), copy(kind, requirement));
  }
  assert.deepEqual(new Set(START_SOURCE_STORE_INVENTORY.map((row) => row.kind)), new Set(['plain', 'sqlite', 'directory']));
  assert.deepEqual(new Set(START_SOURCE_STORE_INVENTORY.map((row) => row.requirement)), new Set(['always', 'after-marker', 'optional']));

  assert.deepEqual(classifyDataDirectoryEntry('seller.json'), copy('plain', 'always'));
  assert.deepEqual(classifyDataDirectoryEntry('wire-journal/'), copy('directory', 'after-marker'));
  assert.deepEqual(classifyDataDirectoryEntry(PARTY_VET_STORE_FILE), copy('sqlite', 'after-marker'));
  assert.deepEqual(classifyDataDirectoryEntry('seller/seller-state.sqlite'), copy('sqlite', 'after-marker'));
  assert.deepEqual(classifyDataDirectoryEntry('seller-approvals.jsonl'), OPTIONAL_PLAIN);

  // A directory row matches only as a directory, and a parent of patterned stores is not itself a store.
  classifies(['wire-journal', 'seller/', 'transport/', 'effects/', 'effects/payments/', 'effects/suspensions/', `effects/suspensions/${HEX64}/`,
    'listing/', `listing/${LISTING_ID}/`, 'seller/sdk-agreements/', 'seller/sdk-agreements/sessions/', 'seller/sdk-receipts/', 'approvals/'],
  UNCLASSIFIED);
  // A path that is not a plain relative path names no store, whatever it ends with.
  classifies(['', '/seller.json', './seller.json', 'seller/../seller.json', 'seller//seller-state.sqlite', 'seller.json/', 'seller.json\0',
    'seller\\seller-state.sqlite'], UNCLASSIFIED);
});

// The directories the receipt store can leave when a process dies while it holds or reclaims its lock.
const UUID_SAMPLE = '123e4567-e89b-12d3-a456-426614174000';
const RECEIPT_LOCK_LEFTOVERS = ['seller-receipts.lock', 'seller-receipts.reclaim',
  ...['candidate', 'stale', 'released'].map((suffix) => `seller-receipts.lock.${UUID_SAMPLE}.${suffix}`),
  ...['candidate', 'stale', 'quarantine'].map((suffix) => `seller-receipts.reclaim.${UUID_SAMPLE}.${suffix}`)];

// One representative path for each family of entries a backup never copies.
const NEVER_COPIED = [
  ['seller key and its copies', ['seller-key.json', 'seller-key.json.1.tmp']],
  ['state lock and process holders', ['seller-state.lock', 'holders/123.sqlite', 'seller/holders/123.sqlite']],
  ['approval lock and channel files', ['seller-approvals.jsonl.policy-lock/', 'approvals/pending.json']],
  ['reserved wallet store and legacy evidence', ['seller-wallet.sqlite', 'evidence/record.json']],
  ['SQLite sidecars', ['transport/transport.sqlite-wal', 'seller/seller-state.sqlite-shm', 'node2-transport.sqlite-journal']],
  ['state and durable-file temporary names', ['seller-state.lock.123.abcdef.tmp', 'seller.json.123.abcdef.tmp']],
  ['interrupted seller-state initialization', ['seller/seller-state-123e4567-e89b-12d3-a456-426614174000.init-journal']],
  ['effect-history temporary record', ['effects/lane/00000001.json.123.abcdef123456.tmp']],
  ['suspension temporary record', [`effects/suspensions/${HEX64}/00000001.json.123.abcdef123456.tmp`]],
  ['SDK temporary and candidate files', ['seller/sdk-agreements/sessions/tmp-abcdef', 'seller/sdk-agreements/sessions/.job.abcdef.tmp',
    'seller/sdk-agreements/locks/job.lock.123e4567-e89b-12d3-a456-426614174000.candidate']],
  ['SDK locks, reclaim and quarantine', ['seller/sdk-agreements/locks/job.lock', 'seller/sdk-fulfilment/locks/job.reclaim',
    'seller/sdk-fulfilment/locks/reclaim-3-job.123e4567-e89b-12d3-a456-426614174000.quarantine']],
  ['receipt lock and reclaim', ['seller/sdk-receipts/seller-receipts.lock', 'seller/sdk-receipts/seller-receipts.reclaim',
    'seller/sdk-receipts/seller-receipts.reclaim.123e4567-e89b-12d3-a456-426614174000.quarantine']],
  // These are directories on disk, so their paths end in `/` and the owner file inside is excluded with them.
  ['receipt lock directories and what they hold', RECEIPT_LOCK_LEFTOVERS.flatMap((name) => [`seller/sdk-receipts/${name}/`, `seller/sdk-receipts/${name}/owner.json`])],
  ['wire journal probes and temporaries', ['wire-journal/probe-0123456789abcdef0123456789abcdef', 'wire-journal/tmp-0123456789abcdef0123456789abcdef',
    'wire-journal/probe-restart-0123456789abcdef0123456789abcdef', 'wire-journal/tmp-restart-0123456789abcdef0123456789abcdef']],
];

test('backup classifier excludes every named non-store family and counts unknown entries', () => {
  for (const [family, paths] of NEVER_COPIED) {
    for (const path of paths) assert.deepEqual(classifyDataDirectoryEntry(path), EXCLUDED, `${family}: ${path}`);
  }
  // Anything neither listed nor excluded is unknown: the backup counts it and copies nothing.
  classifies(['notes.txt', 'seller/notes.sqlite', 'transport/other.sqlite', 'wire-journal/notes'], UNCLASSIFIED);
});

test('the backup never copies the delegated session key file or a temporary of it', () => {
  classifies(['seller-session-key.json', 'seller-session-key.json.123.abcdef.tmp', 'seller-session-key.json.bak'], EXCLUDED);
  classifies(['seller-session-key.JSON', 'other-seller-session-key.json', 'seller-session-key.json/x'], UNCLASSIFIED);
});

test('backup classifier excludes the resume proof ledger a start creates: its directory and every entry in it', () => {
  assert.deepEqual(START_SOURCE_STORE_INVENTORY.filter((row) => isResumeProofLedger(row.path)).map((row) => row.path), ['resume-proofs/', 'resume-proofs/<key>'],
    'a start creates the ledger');
  classifies(['resume-proofs', 'resume-proofs/', `resume-proofs/${HEX64}`, `resume-proofs/${HEX64}.123.abcdef.tmp`, 'resume-proofs/notes'], EXCLUDED);
});

test('backup classifier validates effect, suspension, Listing, wire and fenced-store names', async (t) => {
  // Ordinary effect lanes and their eight-digit records; `suspensions` is never an ordinary lane.
  classifies(['effects/payments/00000001.json', 'effects/a.b-c_d/12345678.json', `effects/${'L'.repeat(128)}/00000000.json`], OPTIONAL_PLAIN);
  classifies([`effects/${'L'.repeat(129)}/00000001.json`, 'effects/.lane/00000001.json', 'effects/-lane/00000001.json', 'effects/la ne/00000001.json',
    'effects/payments/0000001.json', 'effects/payments/000000001.json', 'effects/payments/0000000a.json', 'effects/payments/00000001.json/x',
    'effects/suspensions/00000001.json'], UNCLASSIFIED);

  // A published suspension record wins over the generic lane; its key is exactly 64 lower-case hex digits.
  assert.deepEqual(classifyDataDirectoryEntry(`effects/suspensions/${HEX64}/00000001.json`), OPTIONAL_PLAIN);
  classifies([`effects/suspensions/${HEX64.toUpperCase()}/00000001.json`, `effects/suspensions/${HEX64.slice(1)}/00000001.json`,
    `effects/suspensions/${HEX64}0/00000001.json`, `effects/suspensions/${HEX64}/extra/00000001.json`, `effects/suspensions/${HEX64}/0000001.json`],
  UNCLASSIFIED);
  assert.deepEqual(classifyDataDirectoryEntry(`effects/suspensions/${HEX64}/00000001.json.123.abcdef123456.tmp`), EXCLUDED);

  // The five stage files the Listing writer publishes, each a copied record; no other stage name is.
  const w = await sellerDataDirectory(t);
  const built = signedListing(w.config);
  await publishListingStage(w.dataDirectory, LISTING_ID, 1, built.intent);
  await publishListingStage(w.dataDirectory, LISTING_ID, 2, { presentationSignature: built.presentationSignature });
  await publishListingStage(w.dataDirectory, LISTING_ID, 3, { draft: built.draft });
  await publishListingStage(w.dataDirectory, LISTING_ID, 4, { signature: built.signature });
  await publishListingStage(w.dataDirectory, LISTING_ID, 5, await adoptedStageFields(scriptedNode(publishedCreate(built.listing)), built.listing));
  const stageFiles = readdirSync(join(w.dataDirectory, 'listing', LISTING_ID)).sort();
  assert.deepEqual(stageFiles, ['1-intent.json', '2-presentation.json', '3-draft.json', '4-listing-signature.json', '5-published.json']);
  classifies(stageFiles.map((name) => `listing/${LISTING_ID}/${name}`), OPTIONAL_PLAIN);
  classifies([`listing/${LISTING_ID}/6-other.json`, `listing/${LISTING_ID}/1-intent.txt`, `listing/${LISTING_ID}/intent.json`], UNCLASSIFIED);
  // Listing ids: 1 to 128 of `A-Za-z0-9._~-`, not dots alone.
  classifies(['listing/a.b~c_d-1/3-draft.json', `listing/${'i'.repeat(128)}/3-draft.json`, 'listing/.a/3-draft.json'], OPTIONAL_PLAIN);
  classifies(['listing/.../3-draft.json', `listing/${'i'.repeat(129)}/3-draft.json`, 'listing/bad id/3-draft.json', 'listing/a%2Fb/3-draft.json'],
    UNCLASSIFIED);

  // Wire-journal records: the attempt index is canonical decimal from 0 to Number.MAX_SAFE_INTEGER.
  classifies([`wire-journal/k-${HEX64}`, `wire-journal/o-${OP}.done`], OPTIONAL_PLAIN);
  for (const n of ['0', '17', '9007199254740991']) classifies([`wire-journal/o-${OP}-${n}`, `wire-journal/o-${OP}-${n}.end`], OPTIONAL_PLAIN);
  for (const n of ['01', '9007199254740992', '-1', '']) classifies([`wire-journal/o-${OP}-${n}`, `wire-journal/o-${OP}-${n}.end`], UNCLASSIFIED);
  classifies([`wire-journal/k-${HEX64.toUpperCase()}`, `wire-journal/k-${HEX64.slice(1)}`, `wire-journal/o-${OP}.end`, `wire-journal/k-${HEX64}.done`],
    UNCLASSIFIED);

  // Fenced-store ids are exactly the store's encodeURIComponent output.
  const ids = [encodeURIComponent('job/1 ü'), encodeURIComponent("a-b_c.d!e~f*g'h(i)"), 'x'.repeat(250)];
  for (const store of ['sdk-agreements', 'sdk-fulfilment']) {
    for (const directory of ['sessions', 'hashes', 'settlements']) classifies(ids.map((id) => `seller/${store}/${directory}/${id}.json`), OPTIONAL_PLAIN);
  }
  classifies(['seller/sdk-receipts/seller-receipts.json', 'seller/sdk-receipts/seller-receipts.initialized'], OPTIONAL_PLAIN);
  classifies(['seller/sdk-agreements/sessions/job%2f1.json', 'seller/sdk-agreements/sessions/job 1.json', 'seller/sdk-agreements/sessions/%FF.json',
    'seller/sdk-agreements/sessions/a%2.json', `seller/sdk-agreements/sessions/${'x'.repeat(251)}.json`, 'seller/sdk-agreements/sessions/.json',
    'seller/sdk-agreements/sessions/job', 'seller/sdk-agreements/other/job.json', 'seller/sdk-receipts/other.json'], UNCLASSIFIED);
});
