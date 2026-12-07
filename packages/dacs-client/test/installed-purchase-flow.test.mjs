// The client archive as it ships, installed in an empty directory outside the checkout: a new purchase's discovery proof is read,
// verified and used to sign through its guard by the installed modules. The only unshipped piece is the test's discovery loader,
// copied into the app, which gives the installed endpoint-proof module a stand-in seller instead of DNS and TLS.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { copyWithAdmission, installPackedPair, packageDir } from './helpers/packed-install.mjs';

// Reads and verifies the seller's discovery document with the installed endpoint-proof module, signs one new-purchase pass through
// its guard, and prints one line of JSON.
const DISCOVERY_APP = `
import { registerHooks } from 'node:module';
import { generateKeyPairSync, sign } from 'node:crypto';
import { resolve, answerDiscovery } from './discovery-connector-loader.mjs';
registerHooks({ resolve });
const wire = await import('@kynesyslabs/dacs/wire');
const { obtainEndpointProof } = await import('./node_modules/@kynesyslabs/dacs-client/src/dacs/endpoint-proof.mjs');
const NOW = 1793102400000, publicEndpoint = 'https://seller.example.test';
const local = { endpoint: 'https://rpc.example.invalid/', transportAuthority: 'vector-authority', connectionId: 'vector-conn-1' };
const binding = await wire.bindTp1Profile({ record: wire.TP1_APPROVED_IDENTITY_RECORD, local, readAuthority: async (scope) => ({ local: { ...scope.local },
  chainIdentity: wire.TP1_APPROVED_IDENTITY_RECORD.chainIdentity, provenance: 'TEST-installed', sessionId: scope.sessionId,
  participants: scope.participants.map((claim) => ({ claim, profile: binding.profile, modules: wire.TESTNET_PROFILE_TP1.tuple })) }) });
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const seller = { claim: 'did:demos:agent:' + publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex'), sign: (bytes) => sign(null, bytes, privateKey) };
const listingPin = { listingId: 'TEST-installed', version: 1, contentHash: 'a'.repeat(64) };
const listing = { seller: seller.claim, publicEndpoint, listingPin };
const seen = answerDiscovery({ after() {} }, { binding, local, signer: seller, listingPin, publicEndpoint, now: () => NOW });
let reads = 0;
const readListingEligibility = async (scope) => { reads++; return { ...listing, pricingKind: 'fixed', negotiation: 'negotiate-fixed-price', commitPhase: wire.TP1_COMMIT_PHASE,
  rail: 'pay-dem', delivery: wire.TP1_CAPABILITIES.delivery, service: { kind: 'fixed-text' }, output: wire.TP1_CAPABILITIES.output, buyerRequestInput: false, notBefore: 0, expiresAt: NOW + 60000 }; };
const session = await obtainEndpointProof({ listing, binding, local, now: () => NOW, readListingEligibility });
const keySigner = { claim: seller.claim, sign: () => 'TEST-signature' };
const signed = await session.runSign(async () => { await session.readListingEligibility({ ...listing, now: NOW }); return session.guardSigner(keySigner, { newPurchase: true }).sign(Buffer.from('TEST')); });
const unread = await session.runSign(async () => session.guardSigner(keySigner, { newPurchase: true }).sign(Buffer.from('TEST'))).then(() => 'signed', (error) => error.code);
process.stdout.write(JSON.stringify({ ready: session.proof.ready, discoveryReads: seen.reads.length, listingReads: reads, signed, unread }) + '\\n');
`;
// Loads the installed package root and reports the installed purchase admission.
const ROOT_APP = `
const client = await import('@kynesyslabs/dacs-client');
const { PURCHASE_ADMISSION } = await import('./node_modules/@kynesyslabs/dacs-client/src/dacs/purchase-admission-state.mjs');
process.stdout.write(JSON.stringify({ loaded: typeof client.createProtocolPurchases === 'function', admission: PURCHASE_ADMISSION }) + '\\n');
`;
const lastLine = (output) => JSON.parse(String(output).trim().split('\n').at(-1));

test('an archive installed outside the checkout runs the production new-purchase discovery path through the unshipped fixture loader and fails if a required client module is missing from files', (t) => {
  const { app, run } = installPackedPair(t);
  cpSync(join(packageDir, 'test/helpers/discovery-connector-loader.mjs'), join(app, 'discovery-connector-loader.mjs'));
  writeFileSync(join(app, 'discovery.mjs'), DISCOVERY_APP);
  writeFileSync(join(app, 'root.mjs'), ROOT_APP);
  assert.deepEqual(lastLine(run(process.execPath, ['discovery.mjs'], app)), { ready: true, discoveryReads: 1, listingReads: 2, signed: 'TEST-signature', unread: 'listing_unsupported' });
  assert.deepEqual(lastLine(run(process.execPath, ['root.mjs'], app)), { loaded: true, admission: 'testnet-tp1' });
  // Without a module the root's import closure reaches, the installed package does not load.
  rmSync(join(app, 'node_modules/@kynesyslabs/dacs-client/src/dacs/endpoint-proof.mjs'));
  assert.throws(() => run(process.execPath, ['root.mjs'], app), /ERR_MODULE_NOT_FOUND|Cannot find module/);
  // The hold control: a held copy of the same package installs and loads with purchases held.
  const held = installPackedPair(t, { clientDir: copyWithAdmission(t, 'held') });
  writeFileSync(join(held.app, 'root.mjs'), ROOT_APP);
  assert.deepEqual(lastLine(held.run(process.execPath, ['root.mjs'], held.app)), { loaded: true, admission: 'held' });
});
