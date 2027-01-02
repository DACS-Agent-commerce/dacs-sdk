// The talk command on the private network of a signed profile: which addresses it takes, whose identity it uses, how its purchase
// store is marked and which settings it gets. A node on this machine answers recorded replies. No seller, no other network, no funds.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize } from '@kynesyslabs/dacs';
import { loadRigProfile, withRigProfile } from '@kynesyslabs/dacs/rig';
import { PASSPHRASE, addressOfFixture, keystoreDir } from '../../packages/dacs-client/test/helpers/keystore-world.mjs';
import { scriptedNode } from '../../packages/dacs-client/test/helpers/tp1-node-fixture.mjs';
import { fakeNode } from '../rig/fake-node.mjs';
import replies from '../rig/node-replies-b4f11ef.json' with { type: 'json' };
import enrollment from '../../packages/dacs-seller/test/vectors/enrollment/test-public-key.json' with { type: 'json' };
import { SELLER } from './fixtures.mjs';
import { createScriptedTerminal } from './testnet-buy-terminal.mjs';

const wire = await import('@kynesyslabs/dacs/wire'), client = await import('@kynesyslabs/dacs-client');
const { TP1_APPROVED_IDENTITY_RECORD } = wire;
const module = path => new URL(path, import.meta.url).href;
const PROTOCOL = module('../../packages/dacs-client/src/dacs/protocol-purchases.mjs'), WINDOW = module('../../packages/dacs-client/src/dacs/rfq-window.mjs');
const VERIFIER = module('../../packages/dacs-client/src/listing/read-only-verifier.mjs');
const JOINING = module('../../packages/dacs-client/src/host/two-sided-composition.mjs');
const TALK = module('../../scripts/testnet-buy/talk.mjs'), quiet = { write() {} };
const reached = Object.assign(new Error('TEST-stop'), { code: 'test_reached' });

// Replaced here only: the switch and the message server of a talk, the reader of a Listing, the seller's enrollment, and the joining of
// both checks, where each opened buyer stops. Everything before that point is the real driver, wallet session and purchase store.
let joined, verifierOptions;
mock.module('@kynesyslabs/dacs/wire', { namedExports: { ...wire, installedRelays: [{}] } });
mock.module('@kynesyslabs/dacs-client', { namedExports: { ...client, openBuyerEnrollment: async () => ({ entriesFor: () => [], close() {} }) } });
mock.module(PROTOCOL, { namedExports: { ...await import(PROTOCOL), priceTalksOn: () => true } });
mock.module(WINDOW, { namedExports: { ...await import(WINDOW), rangeSelection: () => ({ initiator: 'buyer', range: { lower: '1', upper: '3' } }) } });
mock.module(VERIFIER, { namedExports: { ...await import(VERIFIER), createReadOnlyListingVerifier(options) {
  verifierOptions = options;
  return { verify: async selected => ({ ...selected, listing: { seller: { publicEndpoint: sellerOrigin } }, contentHash: 'a'.repeat(64), anchor: null }) };
} } });
mock.module(JOINING, { namedExports: { ...await import(JOINING), async composeBuyerTwoSided(input) {
  const marked = input.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'dacs_purchase_network'").get();
  joined = { ...input, stamp: marked && input.db.prepare('SELECT stamp FROM dacs_purchase_network').get().stamp };
  throw reached;
} } });
const { readClientConfig } = await import('../../scripts/qualification-client-driver.mjs');
const { TEXT, runTalk } = await import(TALK);
const { runTestnetBuy } = await import('../../scripts/testnet-buy.mjs');
const { runRigTestnetBuy } = await import('../../scripts/rig/testnet-buy.mjs');
const { openOwnerLimits, ownerLimitsFile, saveOwnerLimits } = await import('../../packages/dacs-client/src/host/owner-limits.mjs');
test.after(() => mock.restoreAll());

const PUBLIC = { chainRpcOrigin: 'https://rpc.example.com', directoryOrigin: 'https://directory.example.com', publicOrigin: 'https://shop.example.com' };
let sellerOrigin;

async function setup(t) {
  const node = await fakeNode(t, {}, { replies }), { options, hash } = node, file = options.out, rig = loadRigProfile(file);
  const own = { chainRpcOrigin: options.rpc, directoryOrigin: options.directoryOrigins[0], publicOrigin: options.policyOrigins[0] };
  const keystore = keystoreDir(t).file(), buyerAddress = await addressOfFixture(t);
  const pin = { chainIdentity: rig.chain.genesisHash, publicKey: rig.enrollmentAttestationKey };
  /** A client config file with these addresses and trusted node (the public one, or `pin` of the profile), a state directory of its own, and
   * beside it the seller enrollment file of that network. */
  function config(addresses, trustedNode = enrollment.trustedNode) {
    const dir = mkdtempSync(join(tmpdir(), 'talk-profile-')), path = join(dir, 'buyer.json'), state = join(dir, 'state');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(state, { mode: 0o700 });
    writeFileSync(path, JSON.stringify({ buyerKeystorePath: keystore, buyerAddress, buyerPassphraseFd: '3', durableStoreDir: state, ...addresses,
      listingId: 'TEST-listing', trustedNode, buyerMandateCapOs: '100000000000', paymentInclusionMarginMs: 180_000 }), { mode: 0o600 });
    const { chainIdentity, pinVersion } = trustedNode === pin ? rig.record : TP1_APPROVED_IDENTITY_RECORD;
    writeFileSync(path + '.sellers', JSON.stringify({ entries: [{ claim: SELLER.claim, evidence: 'TEST-owner-approved-record', revoked: false,
      profile: { id: wire.TP1_PROFILE_ID, revision: wire.TP1_PROFILE_REVISION, base: wire.TP1_BASE_REVISION, chainIdentity, pinVersion },
      modules: { ...wire.TESTNET_PROFILE_TP1.tuple } }] }), { mode: 0o600 });
    return path;
  }
  return { file, hash, rig, own, pin, config, keystore, buyerAddress, on: work => withRigProfile(file, work, quiet) };
}

const talkArgs = path => ['talk', '--config', path, '--seller-claim', SELLER.claim, '--listing-version', '1', '--seller-enrollment-file', path + '.sellers'];
function terminal() {
  const { input, output, written } = createScriptedTerminal(), errors = createScriptedTerminal();
  input.isTTY = output.isTTY = true;
  return { io: { stdin: input, stdout: output, stderr: errors.output, now: Date.now }, text: written, errors: errors.written };
}

test('an address counts for talk only where the loaded profile lists it, and without a profile only over https', async t => {
  const { config, own, pin, on } = await setup(t), takes = path => readClientConfig(path).chainRpcOrigin;
  assert.equal(takes(config(PUBLIC)), PUBLIC.chainRpcOrigin);
  for (const addresses of [own, ...Object.keys(own).map(name => ({ ...PUBLIC, [name]: own[name] }))]) {
    assert.throws(() => takes(config(addresses)), { code: 'client_config_invalid' }, 'http without a profile');
  }
  await on(() => {
    assert.equal(takes(config(own, pin)), own.chainRpcOrigin);
    // Not listed, not written exactly as listed, or listed for another use.
    for (const name of Object.keys(own)) for (const value of [PUBLIC[name], 'http://127.0.0.1:9', own[name] + '/', ...Object.values(own).filter(other => other !== own[name])]) {
      assert.throws(() => takes(config({ ...own, [name]: value }, pin)), { code: 'client_config_invalid' }, name + ' ' + value);
    }
  });
});

test('the launcher runs limits and talk inside the profile, and the public command refuses the same file', async t => {
  const { config, own, pin, file, hash } = await setup(t), path = config(own, pin);
  const launch = async argv => { const out = terminal(); return [await runRigTestnetBuy({ argv: ['--network-profile', file, '--profile-sha256', hash, ...argv], io: out.io }), out.text()]; };
  const [saved, shown] = await launch(['limits', '--config', path, '--day', '60', '--purchase', '40', '--fees', '20']);
  assert.deepEqual([saved, shown.includes('Left in the last 24 hours: 60 DEM')], [0, true]);
  // The switch of this build is off, so the command gets no settings and stops there.
  assert.deepEqual(await launch(talkArgs(path)), [1, TEXT.noChecks + '\n']);
  const out = terminal();
  assert.equal(await runTestnetBuy({ argv: talkArgs(path), io: out.io }), 2);
  assert.ok(out.errors().startsWith(TEXT.badConfig), out.errors());
});

// Runs the real talk up to the joining of both checks and returns what reached it.
async function opened({ keystore, buyerAddress }, path, seller) {
  const out = terminal(), limits = ownerLimitsFile(keystore);
  saveOwnerLimits({ file: limits, wallet: buyerAddress, dayOs: '60000000000', purchaseOs: '40000000000', feeOs: '20000000000' });
  openOwnerLimits({ file: limits, wallet: buyerAddress, now: Date.now }).close();
  [joined, verifierOptions, sellerOrigin] = [undefined, undefined, seller];
  const exit = await runTalk({ argv: talkArgs(path), io: out.io, readPassphrase: async () => PASSPHRASE, release: async () => ({ leaseMs: 5_000 }) });
  assert.equal(exit, 1);
  assert.ok(joined, out.text());
  assert.ok(out.text().endsWith('The reason inside the program: test_reached\n'), out.text());
  const { currentProfile, walletAgreement: { rpcUrl, sourceCapability: { pins } }, chain, stamp } = joined;
  return { listing: verifierOptions.pinnedIdentity, reader: chain.pinnedIdentity, session: [currentProfile.chainIdentity, currentProfile.pinVersion],
    source: [pins.chainIdentity, pins.endpoint], rpcUrl, stamp };
}

test('under a profile talk opens the whole buyer with the identity, sources and store mark of that network', async t => {
  const world = await setup(t), { rig, own } = world, { genesisHash } = rig.chain, endpoint = own.chainRpcOrigin + '/', path = world.config(own, world.pin);
  // The second start goes on with the store that the first one left.
  for (const start of ['first', 'second']) {
    assert.deepEqual(await world.on(() => opened(world, path, rig.sellerOrigins[0])), { listing: genesisHash, reader: genesisHash,
      session: [genesisHash, 'rig/' + rig.hash], source: [genesisHash, endpoint], rpcUrl: endpoint, stamp: canonicalize(rig.stamp) }, start);
  }
});

test('without a profile talk keeps the identity of the public testnet and leaves its store unmarked', async t => {
  const world = await setup(t), { chainIdentity, pinVersion } = TP1_APPROVED_IDENTITY_RECORD, endpoint = PUBLIC.chainRpcOrigin + '/';
  t.mock.method(globalThis, 'fetch', scriptedNode().fetch);
  assert.deepEqual(await opened(world, world.config(PUBLIC), 'https://seller.example.com'), { listing: chainIdentity, reader: chainIdentity,
    session: [chainIdentity, pinVersion], source: [chainIdentity, endpoint], rpcUrl: endpoint, stamp: undefined });
});
