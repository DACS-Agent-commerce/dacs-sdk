// The purchase driver on a private network profile, on another profile and on the public testnet: what each accepts and refuses, and
// what it saves. The profile names the chain whose recorded replies the node on this machine serves. No other network, no funds.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmod, mkdir, mkdtemp, open, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { canonicalize } from '@kynesyslabs/dacs';
import { loadRigProfile, withRigProfile, withRigRecovery } from '@kynesyslabs/dacs/rig';
import { TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD, TP1_BASE_REVISION, TP1_PROFILE_ID, TP1_PROFILE_REVISION } from '@kynesyslabs/dacs/wire';
import { OFFLINE_AGREEMENT_MODE } from '@kynesyslabs/dacs-client';
import { makeEnrollment } from '../../scripts/rig/make-enrollment.mjs';
import { composeTestnetBuyer, openBuyerState, readSellerEnrollment } from '../../scripts/testnet-buy/buyer.mjs';
import { assertListingWithinLimit, createRunLatch, openPurchasePolicy, originProblem, validatePurchasePolicy } from '../../scripts/testnet-buy/limits.mjs';
import { writeResultRecord } from '../../scripts/testnet-buy/result-record.mjs';
import { startSellerProcess } from '../../scripts/testnet-buy/seller-process.mjs';
import { createRunRecord } from '../../scripts/testnet-buy/steps.mjs';
import { PASSPHRASE, addressOfFixture, buildCountingSigns, keystoreDir } from '../../packages/dacs-client/test/helpers/keystore-world.mjs';
import { ownNetwork } from '../../packages/dacs-client/test/helpers/own-network.mjs';
import { T0, ok, scriptedNode } from '../../packages/dacs-client/test/helpers/tp1-node-fixture.mjs';
import { fakeNode, signProfile } from '../rig/fake-node.mjs';
import capture from '../rig/live-d-reads.json' with { type: 'json' };
import replies from '../rig/node-replies-b4f11ef.json' with { type: 'json' };
import { SELLER } from './fixtures.mjs';
import { filesOf } from './state-files.mjs';

const quiet = { write() {} };
const PUBLIC_POLICY_ORIGIN = 'https://shop.example.com', PUBLIC_DIRECTORY = 'https://directory.example.com', PUBLIC_SELLER = 'https://seller.example.com';
const PUBLIC_RPC = 'https://rpc.example.com/', OTHER_CHAIN = 'c'.repeat(64);
const POLICY = { use: 'live-testnet', purpose: 'approve purchase', challengeTtlMs: 300_000, handoffTtlMs: 900_000 };
const clock = { now: () => performance.now(), setTimer: setTimeout, clearTimer: clearTimeout };
const withCode = (code) => ({ code });

async function folder(t) {
  const dir = await mkdtemp(join(tmpdir(), 'testnet-buy-profile-'));
  await chmod(dir, 0o700);
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// The three networks a file or an origin can belong to; `on(work)` runs `work` with that network selected.
async function networks(t) {
  const node = await fakeNode(t, {}, { replies }), file = node.options.out, otherFile = join(node.dir, 'other.json');
  await writeFile(otherFile, signProfile({ ...JSON.parse(await readFile(file, 'utf8')), policyOrigins: [...node.options.policyOrigins, 'http://127.0.0.1:8790'] }), { mode: 0o600 });
  const profile = { file, rig: loadRigProfile(file), on: (work) => withRigProfile(file, work, quiet), read: (work) => withRigRecovery(file, work, quiet) };
  const other = { file: otherFile, rig: loadRigProfile(otherFile), on: (work) => withRigProfile(otherFile, work, quiet), read: (work) => withRigRecovery(otherFile, work, quiet) };
  const publicTestnet = { on: async (work) => work(), read: async (work) => work() };
  return { node, endpoint: `${node.options.rpc}/`, origins: node.options, profile, other, publicTestnet };
}

const policyFor = (rig) => validatePurchasePolicy({ ...POLICY, origin: rig ? rig.policyOrigins[0] : PUBLIC_POLICY_ORIGIN });

const enrollmentFor = ({ chainIdentity, pinVersion }) => ({ entries: [{ claim: SELLER.claim, evidence: 'TEST-owner-approved-record', revoked: false,
  profile: { id: TP1_PROFILE_ID, revision: TP1_PROFILE_REVISION, base: TP1_BASE_REVISION, chainIdentity, pinVersion }, modules: { ...TESTNET_PROFILE_TP1.tuple } }] });

test('a policy, Directory or seller origin counts only on the network that lists it', async (t) => {
  const { profile, origins } = await networks(t);
  const [policy] = origins.policyOrigins, [directory] = origins.directoryOrigins;
  assert.equal(originProblem(PUBLIC_DIRECTORY), null);
  assert.equal(policyFor(null).origin, PUBLIC_POLICY_ORIGIN);
  for (const origin of [policy, directory]) assert.notEqual(originProblem(origin), null, origin);
  assert.throws(() => validatePurchasePolicy({ ...POLICY, origin: policy }), withCode('purchase_policy_invalid'));
  await profile.on((rig) => {
    assert.equal(originProblem(directory), null);
    assert.equal(policyFor(rig).origin, policy);
    for (const origin of [PUBLIC_DIRECTORY, policy, `${directory}/`, 'http://127.0.0.1:9999']) assert.notEqual(originProblem(origin), null, origin);
    for (const origin of [PUBLIC_POLICY_ORIGIN, directory]) assert.throws(() => validatePurchasePolicy({ ...POLICY, origin }), withCode('purchase_policy_invalid'), origin);
  });
});

test('the policy file names its network, and only that network opens it again', async (t) => {
  const { profile, other, publicTestnet } = await networks(t);
  for (const [own, foreign] of [[profile, [other, publicTestnet]], [publicTestnet, [profile]]]) {
    const stateDir = await folder(t);
    const tuple = await own.on(() => policyFor(own.rig));
    for (const network of foreign) {
      await assert.rejects(network.on(() => openPurchasePolicy({ stateDir, mode: 'buy', policy: tuple })), withCode('purchase_policy_invalid'), 'a tuple another network checked');
    }
    assert.deepEqual(await readdir(stateDir), []);
    await own.on(() => openPurchasePolicy({ stateDir, mode: 'buy', policy: tuple }));
    const saved = own.rig ? { ...tuple, networkProfile: { kind: 'rig', hash: own.rig.hash } } : tuple;
    assert.equal(await readFile(join(stateDir, 'purchase-policy.json'), 'utf8'), `${canonicalize(saved)}\n`);
    const before = await filesOf(stateDir);
    for (const network of foreign) {
      await assert.rejects(network.read(() => openPurchasePolicy({ stateDir, mode: 'readback', policy: policyFor(network.rig) })), withCode('purchase_policy_invalid'));
    }
    await own.read(() => openPurchasePolicy({ stateDir, mode: 'readback', policy: policyFor(own.rig) }));
    assert.deepEqual(await filesOf(stateDir), before);
  }
  // The other profile lists the same policy origin, so only the stamp tells the two apart.
  assert.equal(profile.rig.policyOrigins[0], other.rig.policyOrigins[0]);
});

test('the result record names the profile it was written under, and a public one names none', async (t) => {
  const { profile, publicTestnet } = await networks(t);
  for (const network of [profile, publicTestnet]) {
    const path = join(await folder(t), 'result.json'), handle = await open(path, 'wx', 0o600);
    const record = Object.assign(createRunRecord(new Date(T0).toISOString()), { endedAt: new Date(T0).toISOString(), stop: { reason: 'none' } });
    t.after(() => handle.close());
    await network.on(() => writeResultRecord(handle, record));
    const saved = JSON.parse(await readFile(path, 'utf8'));
    assert.deepEqual(saved.networkProfile, network.rig && { kind: 'rig', hash: network.rig.hash });
    assert.equal(saved.format, 'dacs-testnet-buy-result/v1');
  }
});

test('an enrolled seller counts only on the network its entry names, by chain and by pin', async (t) => {
  const { profile, other, publicTestnet } = await networks(t), dir = await folder(t);
  const read = async (name, record) => {
    const file = join(dir, `${name}.json`);
    await writeFile(file, JSON.stringify(enrollmentFor(record)), { mode: 0o600 });
    return async () => (await readSellerEnrollment({ file })).entriesFor(SELLER.claim).length;
  };
  const own = await read('own', profile.rig.record), foreign = await read('other', other.rig.record), shared = await read('public', TP1_APPROVED_IDENTITY_RECORD);
  const wrongChain = await read('chain', { ...profile.rig.record, chainIdentity: OTHER_CHAIN });
  assert.equal(await profile.on(own), 1);
  assert.equal(await publicTestnet.on(shared), 1);
  for (const entry of [foreign, shared, wrongChain]) await assert.rejects(profile.on(entry), withCode('seller_enrollment_invalid'));
  for (const entry of [own, foreign, wrongChain]) assert.equal(await publicTestnet.on(entry), 0);
});

test('a file that also lists a private seller still enrolls the public one, and only without a profile', async (t) => {
  const { profile, publicTestnet } = await networks(t), file = join(await folder(t), 'mixed.json');
  const [open] = enrollmentFor(TP1_APPROVED_IDENTITY_RECORD).entries, [hidden] = enrollmentFor(profile.rig.record).entries;
  const claim = `did:demos:agent:${'d'.repeat(64)}`, write = (entries) => writeFile(file, JSON.stringify({ entries }), { mode: 0o600 });
  for (const entries of [[open, { ...hidden, claim }], [{ ...hidden, claim }, open]]) {
    await write(entries);
    const enrollment = await publicTestnet.on(() => readSellerEnrollment({ file }));
    for (const network of [publicTestnet, profile]) await network.on(() => {
      assert.deepEqual(enrollment.entriesFor(SELLER.claim), [open]);
      assert.deepEqual(enrollment.entriesFor(claim), []);
    });
    await assert.rejects(profile.on(() => readSellerEnrollment({ file })), withCode('seller_enrollment_invalid'));
  }
  // One claim on both networks is still a claim named twice.
  await write([open, hidden]);
  await assert.rejects(publicTestnet.on(() => readSellerEnrollment({ file })), withCode('seller_enrollment_invalid'));
});

test('the purchase database is stamped before its tables exist, and another network neither writes nor reads it', async (t) => {
  const { profile, other, publicTestnet } = await networks(t);
  for (const [own, foreign] of [[profile, [other, publicTestnet]], [publicTestnet, [profile]]]) {
    const stateDir = await folder(t), now = () => T0;
    const state = await own.on(() => openBuyerState({ stateDir, mode: 'buy', validatedPolicy: policyFor(own.rig), now }));
    state.db.prepare('INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, ?, ?, ?)').run('local:TEST', 'local-wallet', 'TEST', new Date(T0).toISOString());
    const purchase = own.on(() => state.ops.createIdempotent({ accountId: 'local:TEST', kind: 'purchase', idempotencyKey: 'TEST-key', request: {}, status: 'agreement_pending',
      terms: {}, termsHash: 'TEST-terms-hash', expiresAt: new Date(T0 + 3_600_000).toISOString(), jobId: null }));
    await purchase;
    state.close();

    const db = new DatabaseSync(join(stateDir, 'purchases.sqlite'), { readOnly: true });
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY rowid").all().map(({ name }) => name);
    assert.equal(tables[0] === 'dacs_purchase_network', own === profile, tables.join(' '));
    assert.equal(tables.includes('rig_network_profile'), false);
    if (own.rig) assert.equal(db.prepare('SELECT stamp FROM dacs_purchase_network').get().stamp, canonicalize(own.rig.stamp));
    db.close();

    const before = await filesOf(stateDir), readback = (network) => network.read(async () => {
      const opened = await openBuyerState({ stateDir, mode: 'readback', validatedPolicy: policyFor(network.rig), now });
      opened.close();
    });
    await readback(own);
    for (const network of foreign) await assert.rejects(readback(network), withCode('purchase_store_profile_mismatch'));
    assert.deepEqual(await filesOf(stateDir), before);

    // The same database without its secret is a buy's leftover: the other network's buy adds no table to it.
    await rm(join(stateDir, 'handoff-secret'));
    const left = (await filesOf(stateDir))['purchases.sqlite'];
    for (const network of foreign) {
      await assert.rejects(network.on(() => openBuyerState({ stateDir, mode: 'buy', validatedPolicy: policyFor(network.rig), now })), (error) => {
        assert.deepEqual([error.code, error.cause.code], ['state_dir_invalid', 'purchase_store_profile_mismatch']);
        return true;
      });
      await rm(join(stateDir, 'handoff-secret'));
    }
    assert.equal((await filesOf(stateDir))['purchases.sqlite'], left);
  }
});

test('a read-only profile scope creates no state', async (t) => {
  const { profile } = await networks(t), stateDir = await folder(t);
  await profile.read(async (rig) => {
    const policy = policyFor(rig);
    await assert.rejects(openPurchasePolicy({ stateDir, mode: 'buy', policy }), { code: 'rig_profile_invalid', reason: 'read_only' });
    await assert.rejects(openBuyerState({ stateDir, mode: 'buy', validatedPolicy: policy, now: () => T0 }), { code: 'rig_profile_invalid', reason: 'read_only' });
  });
  assert.deepEqual(await readdir(stateDir), []);
});

// A seller child that reports `publicOrigin` and exits on SIGTERM.
function sellerChild(publicOrigin) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stdout.write(`listening: http://127.0.0.1:8080\npublic origin: ${publicOrigin}\n`);
  child.signals = [];
  child.kill = (signal) => { child.signals.push(signal); child.emit('exit', 0, null); return true; };
  return child;
}

test('the seller process must name the buyer\'s profile, or none when the buyer has none, and report an origin of that network', async (t) => {
  const { profile, other, publicTestnet, origins } = await networks(t);
  const start = async (network, named, publicOrigin) => {
    const sellerDataDir = await folder(t), stateDir = await folder(t), children = [];
    await writeFile(join(sellerDataDir, 'seller.json'), JSON.stringify({ listener: { mode: 'proxy', host: '127.0.0.1' }, ...(named && { networkProfile: named }) }));
    const spawnImpl = () => { children.push(sellerChild(publicOrigin)); return children[0]; };
    const outcome = await network.on(() => startSellerProcess({ sellerDataDir, stateDir, spawnImpl, clock, fetchImpl: async () => ({ status: 200 }) })).then(
      async (seller) => { await seller.stop(); return seller.publicOrigin; }, (error) => error.code);
    return { outcome, spawned: children.length, signals: children[0]?.signals ?? [] };
  };
  const [listed] = origins.sellerOrigins, own = { kind: 'rig', file: profile.file }, foreign = { kind: 'rig', file: other.file };
  assert.deepEqual(await start(profile, own, listed), { outcome: listed, spawned: 1, signals: ['SIGTERM'] });
  assert.deepEqual(await start(publicTestnet, undefined, PUBLIC_SELLER), { outcome: PUBLIC_SELLER, spawned: 1, signals: ['SIGTERM'] });
  for (const [network, named] of [[profile, undefined], [profile, foreign], [profile, { ...own, extra: 1 }], [profile, { kind: 'rig', file: join(tmpdir(), 'TEST-absent.json') }], [publicTestnet, own], [publicTestnet, foreign]]) {
    assert.deepEqual(await start(network, named, listed), { outcome: 'seller_config_invalid', spawned: 0, signals: [] }, JSON.stringify(named));
  }
  for (const [network, named, origin] of [[profile, own, PUBLIC_SELLER], [profile, own, 'http://127.0.0.1:9999'], [publicTestnet, undefined, listed]]) {
    assert.deepEqual(await start(network, named, origin), { outcome: 'seller_output_invalid', spawned: 1, signals: ['SIGTERM'] }, origin);
  }
});

// The buyer's composition over a private state directory, with what `change` replaces.
async function compose(t, rig, change = {}) {
  const dir = await folder(t), stateDir = join(dir, 'state'), sellerEnrollmentFile = join(dir, 'enrollment.json');
  await mkdir(stateDir, { mode: 0o700 });
  await writeFile(sellerEnrollmentFile, JSON.stringify(enrollmentFor(rig?.record ?? TP1_APPROVED_IDENTITY_RECORD)), { mode: 0o600 });
  const asked = [];
  const buyer = await composeTestnetBuyer({ stateDir, mode: 'buy', transportAuthority: 'TEST-buyer', keystorePath: keystoreDir(t).file(), passphrase: PASSPHRASE,
    buyerAddress: await addressOfFixture(t), feeCeilingOs: '18000000000', paymentInclusionMarginMs: 180_000, latch: createRunLatch(), approval: { approve: async (request) => { asked.push(request); return false; } },
    clock, now: Date.now, directoryOrigin: rig ? rig.directoryOrigins[0] : PUBLIC_DIRECTORY, purchasePolicy: policyFor(rig), sellerEnrollmentFile,
    selection: { listingId: 'TEST-listing', version: 1, seller: SELLER.claim }, ...change });
  t.after(() => buyer.close());
  return { buyer, stateDir, asked };
}

test('the buyer binds the node of its own network only: without a profile a private or other chain is refused, with one the public testnet, mainnet and any other chain', async (t) => {
  const { node, profile, endpoint } = await networks(t), publicNode = scriptedNode();
  await addressOfFixture(t);
  await profile.on(async (rig) => {
    const { buyer } = await compose(t, rig, { rpcUrl: endpoint });
    assert.deepEqual([buyer.binding.profile.chainIdentity, buyer.binding.profile.pinVersion], [rig.chain.genesisHash, `rig/${rig.hash}`]);
    assert.equal(await buyer.readTransactionFees(), 3_000_000_000n);
  });
  const { buyer } = await compose(t, null, { rpcUrl: PUBLIC_RPC, fetchImpl: publicNode.fetch });
  assert.equal(buyer.binding.profile.pinVersion, TP1_APPROVED_IDENTITY_RECORD.pinVersion);

  // The address is the network's own each time, so only what the node answers is wrong.
  await assert.rejects(compose(t, null, { rpcUrl: PUBLIC_RPC, fetchImpl: async (_url, init) => {
    const answer = await fetch(endpoint, init);
    return new Response(answer.body, { status: answer.status, headers: answer.headers });
  } }), withCode('wrong_block'));
  const answerAs = (message, change) => node.setHandler((asked, _data, res) => {
    if (asked !== message) return false;
    const reply = JSON.parse(replies.find((row) => row.message === message).raw);
    change(reply.response);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
    return true;
  });
  for (const [message, change, code, why, text] of [
    ['getChainIdentity', { genesisHash: TP1_APPROVED_IDENTITY_RECORD.chainIdentity }, 'unavailable', 'rig_chain_refused'],
    ['getChainIdentity', { chainId: 'demos-mainnet' }, 'unavailable', 'rig_chain_refused'],
    // Another chain number is refused before the keystore is opened.
    ['getNetworkInfo', { chainId: 1 }, undefined, undefined, 'The node does not match the signed deployment'],
    ['getChainIdentity', { genesisHash: OTHER_CHAIN }, 'tp1_connection_unverified'],
  ]) {
    answerAs(message, (response) => Object.assign(response, change));
    await profile.on((rig) => assert.rejects(compose(t, rig, { rpcUrl: endpoint }), (error) => {
      assert.equal(error.code, code, JSON.stringify(change));
      if (why) assert.equal(error.cause.message, why, JSON.stringify(change));
      if (text) assert.equal(error.message, text, JSON.stringify(change));
      return true;
    }));
  }
  answerAs('getChainIdentity', () => {});
  await profile.on((rig) => compose(t, rig, { rpcUrl: endpoint }));

  // The public testnet is one genesis block: the same node with only that block's hash changed is another chain, mainnet included.
  const bindWithGenesis = (hash) => {
    publicNode.intercept = ({ body }) => (body?.params[0].message === 'getBlockByNumber' && body.params[0].data.blockNumber === 0
      ? Response.json(ok({ number: 0, status: 'confirmed', hash, content: {} })) : null);
    return compose(t, null, { rpcUrl: PUBLIC_RPC, fetchImpl: publicNode.fetch });
  };
  await bindWithGenesis(TP1_APPROVED_IDENTITY_RECORD.chainIdentity);
  await assert.rejects(bindWithGenesis(OTHER_CHAIN), withCode('tp1_connection_unverified'));
});

test('a Listing recorded on a private network is read, priced and prepared under its profile, and not transactable without one', async (t) => {
  const { listings: [summary] } = capture.directoryListings, { listingId, version, publicEndpoint, seller: { primaryClaim: seller } } = summary;
  const now = t.mock.method(Date, 'now', () => summary.catalogObservedAt + 1000), selection = { listingId, version, seller };
  const { profile, endpoint, node } = await networks(t), buyerAddress = await addressOfFixture(t);
  const replyTo = (message) => JSON.parse(capture.nodeReplies.find((row) => row.message === message).raw), program = replyTo('getStorageProgram').response;
  node.setHandler((message, data, res) => {
    const recorded = capture.nodeReplies.some((row) => row.message === message) && replyTo(message);
    if (!recorded) return false;
    // The one name that was recorded; the node has no other, and the buyer's account is new.
    if (message === 'searchStoragePrograms' && data.query !== program.programName) recorded.response = [];
    if (message === 'getAddressNonce' && data.address === buyerAddress) recorded.response = 0;
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(recorded));
    return true;
  });
  const reads = [];
  const fetchFor = (directory) => async (url, init) => {
    const { origin, pathname } = new URL(url);
    if (origin === directory && pathname === '/api/dacs/listings') return Response.json(capture.directoryListings);
    if (origin === directory && pathname.startsWith('/api/dacs/listings/')) return Response.json(program.data);
    reads.push(pathname);
    return pathname === '/' ? fetch(endpoint, init) : Response.json({ success: true, ...program });
  };
  const sellerEnrollmentFile = join(node.dir, 'enrollment.json');
  await makeEnrollment({ file: profile.file, claim: seller, out: sellerEnrollmentFile }, quiet);

  await profile.on(async (rig) => {
    const { buyer, asked } = await compose(t, rig, { rpcUrl: endpoint, fetchImpl: fetchFor(rig.directoryOrigins[0]), now, selection, sellerEnrollmentFile, buyerAddress });
    const verified = await buyer.verifier.verify(selection);
    assert.equal(verified.transactable, true, JSON.stringify(verified.checks));
    assert.equal(verified.contentHash, summary.contentHash);
    assert.deepEqual(verified.evidence.networkProfile, rig.stamp);
    const fees = await buyer.readTransactionFees() - 1_000_000_000n;
    const debit = assertListingWithinLimit(verified, '18000000000', fees);
    assert.equal(assertListingWithinLimit(verified, String(debit), fees), debit);
    assert.throws(() => assertListingWithinLimit(verified, String(debit - 1n), fees), withCode('write-fee-cap'));
    assert.throws(() => buyer.registerVerifiedSeller(verified, { publicOrigin: PUBLIC_SELLER }), withCode('selection_mismatch'));
    buyer.registerVerifiedSeller(verified, { publicOrigin: publicEndpoint });
    const { operation } = await buyer.service.prepare({ ...selection, accountId: buyer.accountId, walletAddress: buyer.walletAddress, idempotencyKey: 'TEST-recorded', protocol: OFFLINE_AGREEMENT_MODE });
    assert.equal(operation.terms.protocol.wireProfile.pinVersion, rig.record.pinVersion);
    const { operationId, token } = buyer.soleRetainedPurchase();
    const { operation: begun } = await buyer.service.agreementBeginRequest({ operationId, token, address: buyer.walletAddress });
    assert.equal(begun.state.protocol.sessionBegin.scope.seller, seller);
    assert.deepEqual(asked, []);
  });
  assert.ok(reads.includes(`/storage-program/${program.storageAddress}`), reads.join(' '));

  const publicNode = scriptedNode(), directory = fetchFor(PUBLIC_DIRECTORY);
  const fetchImpl = (url, init) => (new URL(url).origin === new URL(PUBLIC_RPC).origin && new URL(url).pathname === '/' ? publicNode.fetch(url, init) : directory(url, init));
  const { buyer } = await compose(t, null, { rpcUrl: PUBLIC_RPC, fetchImpl, now, selection, buyerAddress });
  const { transactable, checks } = await buyer.verifier.verify(selection);
  assert.deepEqual([transactable, checks.filter(({ ok: passed }) => !passed).map(({ name }) => name)], [false, ['standard-reader-verified']]);
});

test('a message reaches the key only when approved, and only under the profile the buyer was opened with: not after it ended, and not under another one', async (t) => {
  const { Demos } = await (await import('../../packages/dacs-client/src/wallet/node-demos-loading.mjs')).loadNodeDemos(), { signMessage } = Demos.prototype;
  await addressOfFixture(t);
  for (const change of ['kept', 'declined', 'ended', 'switched']) {
    const own = await ownNetwork(t, { replies }), other = await ownNetwork(t, { replies });
    let buyer, asked = 0;
    const approve = async () => {
      asked++;
      // The profile's end waits for the write in progress, so it is not awaited here.
      if (change === 'ended') { void own.close(); await new Promise((resolve) => { setImmediate(resolve); }); }
      return change !== 'declined';
    };
    const keyCalls = await buildCountingSigns(t, { build: async () => { ({ buyer } = await own.run(() => compose(t, own.rig, { rpcUrl: own.endpoint, approval: { approve } }))); } });
    if (change === 'switched') t.mock.method(Demos.prototype, 'signMessage', function (...args) { return other.run(() => Reflect.apply(signMessage, this, args)); });
    const answer = await own.run(() => buyer.wallet.request({ method: 'sign', params: ['TEST-message'] }));
    assert.deepEqual([asked, answer.success, keyCalls.inner], [1, change === 'kept', change === 'kept' ? 1 : 0], change);
    t.mock.restoreAll();
  }
});
