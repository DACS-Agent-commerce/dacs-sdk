// Verifies that without a selected rig profile, signed transaction messages and saved seller records
// match the canonical public TP-1 byte vectors without any networkProfile field.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';

// The two-sided build must be in place before any part of the SDK is loaded. Its public bytes are those of the ordinary build.
await import(new URL('../../../test/wire/privateProfile.mjs', import.meta.url).href);
const { sha256Hex } = await import('@kynesyslabs/dacs');
const { signatureDomainFromNetworkInfo, transactionSignatureMessage } = await import('../src/dacs/signature-domain.mjs');
const { assertKitDataFormat } = await import('../src/dacs/kit-data-format.mjs');
const { createEffectHistory } = await import('../src/dacs/effect-history.mjs');
const { createOperationSuspensions } = await import('../src/dacs/operation-suspension.mjs');
const { appendApprovalLedgerLine } = await import('../src/devnet-demo/approval-ledger-append.mjs');
const { createPaymentEvidenceWalletJournal } = await import('../src/dacs/payment-evidence-wallet-journal.mjs');
const { createSellerTransportStore } = await import('../src/dacs/seller-transport-auth.mjs');
const { publishListingStage } = await import('../src/cli/listing-publication-record.mjs');
const { buildUnsignedIdentityBundle } = await import('../src/dacs/listing.mjs');

// Canonical public TP-1 signed message and saved record byte vectors.
const PUBLIC_TP1_VECTORS = Object.freeze({
  bareMsg: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  preForkMsg: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  postForkMsg: 'demos-tx:v1:1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  kitFormat: '{"format":"dacs-kit-data/tp1-1"}\n',
  effectRec: '{"artifactHash":"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc","lane":"lane-1","operationId":"op-1","pinVersion":"tp1","seq":1,"state":"observed"}\n',
  suspRec: '{"boundary":"EB1","cause":"seller_stopped","lane":"71a0ef7195df486543f63f0cb1dff83ee245c10fb566219b128a7fa99a8bbbac","observedAt":1700000000000,"operationId":"op-1","seq":1,"state":"suspended"}\n',
  ledgerLine: '{"format":"dacs-seller-approval/v1","decision":"approved","recordedAt":1700000000000}\n',
  trConfig: '{"listingPin":{"contentHash":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","listingId":"l-1","version":1},"seller":"did:demos:agent:1111111111111111111111111111111111111111111111111111111111111111","storeVersion":"1"}',
  stage1: '{"format":"dacs-seller-listing-stage/v1","stage":1,"listingId":"l-1","listingVersion":1,"terms":{"seller":"did:demos:agent:1111111111111111111111111111111111111111111111111111111111111111","listingId":"l-1","displayName":"Shop","title":"T","description":"D","category":"c","tags":[],"publicEndpoint":"https://shop.example","priceDem":"1","deadlineSecAfterCommit":60},"presentedAt":1700000000,"notBefore":1700000000,"notAfter":1700086400,"unsignedIdentityBundle":{"bundleVersion":"1","presentedBy":"did:demos:agent:1111111111111111111111111111111111111111111111111111111111111111","presentedAt":1700000000,"sessionNonce":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","claims":[{"ref":"did:demos:agent:1111111111111111111111111111111111111111111111111111111111111111"}]},"bundleHash":"d1842edfbbb2859dd3ff1550bc3dc0392db3f86e5e018d4090a249e4e7ed3a99","message":"dacs-bundle-presentation:v1:d1842edfbbb2859dd3ff1550bc3dc0392db3f86e5e018d4090a249e4e7ed3a99"}\n',
});

test('unselected public network produces exact TP-1 signed messages and saved record bytes', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'dacs-seller-unselected-'));
  const dir = join(base, 'priv');
  mkdirSync(dir, { mode: 0o700 });
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const hash = 'a'.repeat(64);
  const bareDomain = signatureDomainFromNetworkInfo({ chainId: 1, forks: { osDenomination: { activated: true }, signatureDomain: { activated: false, activationHeight: 100 } } });
  const activeDomain = signatureDomainFromNetworkInfo({ chainId: 1, forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight: 100 } } });
  assert.equal(transactionSignatureMessage(bareDomain, hash), PUBLIC_TP1_VECTORS.bareMsg);
  assert.equal(transactionSignatureMessage(activeDomain, hash, 99), PUBLIC_TP1_VECTORS.preForkMsg);
  assert.equal(transactionSignatureMessage(activeDomain, hash, 100), PUBLIC_TP1_VECTORS.postForkMsg);

  await assertKitDataFormat(dir);
  assert.equal(readFileSync(join(dir, 'kit-format.json'), 'utf8'), PUBLIC_TP1_VECTORS.kitFormat);

  const history = createEffectHistory({ dataDirectory: dir });
  await history.append('lane-1', { operationId: 'op-1', state: 'observed', pinVersion: 'tp1', artifactHash: 'c'.repeat(64) });
  assert.equal(readFileSync(join(dir, 'effects', 'lane-1', '00000001.json'), 'utf8'), PUBLIC_TP1_VECTORS.effectRec);

  const susp = createOperationSuspensions({ dataDirectory: dir, now: () => 1700000000000 });
  await susp.suspend({ operationId: 'op-1', cause: 'seller_stopped', boundary: 'EB1' });
  assert.equal(readFileSync(join(dir, 'effects', 'suspensions', sha256Hex('op-1'), '00000001.json'), 'utf8'), PUBLIC_TP1_VECTORS.suspRec);

  const ledgerPath = join(dir, 'approvals.jsonl');
  appendApprovalLedgerLine(ledgerPath, { format: 'dacs-seller-approval/v1', decision: 'approved', recordedAt: 1700000000000 });
  assert.equal(readFileSync(ledgerPath, 'utf8'), PUBLIC_TP1_VECTORS.ledgerLine);

  const pePath = join(dir, 'pe.sqlite');
  const peJournal = createPaymentEvidenceWalletJournal({
    path: pePath, signCreate: async () => {}, broadcast: async () => {},
    readAccountNonce: async () => 0, readTransactionState: async () => ({ state: 'absent' }),
  });
  peJournal.close();
  const peDb = new Database(pePath, { readonly: true });
  const peMetaKeys = peDb.prepare('SELECT key FROM journal_meta ORDER BY key').all().map((r) => r.key);
  peDb.close();
  assert.deepEqual(peMetaKeys, ['journal-id']);

  const trPath = join(dir, 'transport.sqlite');
  const trStore = createSellerTransportStore({ path: trPath });
  trStore.bind({ seller: `did:demos:agent:${'1'.repeat(64)}`, listingPin: { listingId: 'l-1', version: 1, contentHash: 'b'.repeat(64) } });
  trStore.close();
  const trDb = new Database(trPath, { readonly: true });
  const trConfig = trDb.prepare("SELECT value FROM peer_meta WHERE key = 'config'").get().value;
  trDb.close();
  assert.equal(trConfig, PUBLIC_TP1_VECTORS.trConfig);

  const addr = `0x${'1'.repeat(64)}`;
  const seller = `did:demos:agent:${'1'.repeat(64)}`;
  const { bundle, bundleHash, message } = buildUnsignedIdentityBundle({ address: addr, presentedAt: 1700000000, sessionNonce: 'a'.repeat(32) });
  await publishListingStage(dir, 'l-1', 1, {
    listingVersion: 1,
    terms: { seller, listingId: 'l-1', displayName: 'Shop', title: 'T', description: 'D', category: 'c', tags: [], publicEndpoint: 'https://shop.example', priceDem: '1', deadlineSecAfterCommit: 60 },
    presentedAt: 1700000000, notBefore: 1700000000, notAfter: 1700086400,
    unsignedIdentityBundle: bundle, bundleHash, message,
  });
  assert.equal(readFileSync(join(dir, 'listing', 'l-1', '1-intent.json'), 'utf8'), PUBLIC_TP1_VECTORS.stage1);
});

test('the first start fixes the early commitment setting for the directory', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-commitment-setting-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await assertKitDataFormat(dir, undefined, true);
  const marker = readFileSync(join(dir, 'kit-format.json'));
  assert.equal(JSON.parse(marker).commitOnSignature, true);
  assert.equal(await assertKitDataFormat(dir), true);
  assert.deepEqual(readFileSync(join(dir, 'kit-format.json')), marker);
  await assert.rejects(assertKitDataFormat(dir, undefined, false), { code: 'commit_on_signature_invalid' });
  assert.equal(await assertKitDataFormat(dir, undefined, true), true);
  assert.deepEqual(readFileSync(join(dir, 'kit-format.json')), marker);
});
