// Owner-first storage-program lookup on the seller SR-2 adapter: known addresses are read before the name index,
// each candidate's exact owner is checked before its payload, and unresolved lookups never report absence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize, finalityCommitmentAddress, sha256Hex } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { createDemosSr2Adapter, createInMemoryDemosSr2Journal, DEMOS_SR2_FIXTURE_CHAIN_IDENTITY } from '../src/dacs/demos-sr2-adapter.mjs';
import { createDevnetDemoArtifactAnchor } from '../src/devnet-demo/artifact-anchor.mjs';
import { sdkSignedCandidate } from '../src/devnet-demo/artifact-projection-check.mjs';
import { createOperatorBuyerAccess } from '../src/devnet-demo/buyer-access.mjs';
import { createDevnetDemoTransport, DEVNET_DELIVERY_POLICY, DEVNET_DEMO_ARTIFACT_POLICY, DEVNET_DEMO_ARTIFACT_TYPES, DEVNET_SETTLEMENT_POLICY } from '../../dacs-client/src/wallet/devnet-native-transport.mjs';
import { nativeWalletLaneKey } from '../../dacs-client/src/wallet/effect-history.mjs';
import { readOnlyBoundary } from '../../dacs-client/test/helpers/read-only-boundary.mjs';
import { nodeStorageAnswer } from '../../../test/helpers/node-transaction-answer.mjs';
import { anchorFixture, passThroughRunCreate, unreachableReopen, withPassDefaults } from './helpers/anchor-isolated-fixture.mjs';
import { readbackFixture } from './helpers/sr2-readback-fixture.mjs';
import { buyer, JOB, NOW, seller } from './helpers/protocol-fixture.mjs';

const RPC_ORIGIN = 'http://127.0.0.1:9922';
const NEXT_JOB = '01J8N4YV7YVYQ4DB7M8T4C7W0B';
const OTHER_OWNER = `0x${'22'.repeat(32)}`;
const addressOf = (index) => `stor-${index.toString(16).padStart(40, '0')}`;
const listRow = (storageAddress, programName) => ({
  storageAddress,
  programName,
  encoding: 'json',
  sizeBytes: 256,
  storageLocation: 'onchain',
  createdAt: '2026-10-27T07:22:35.373Z',
  updatedAt: '2026-10-27T07:22:35.373Z',
});
const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status,
  headers: { 'content-type': 'application/json', 'x-dacs-simulation': 'fixture' },
});

function createSellerNodeWorld({ includeOwnInList = true, ownPresent = true, retainedNativeAddress, adapterOptions = {} } = {}) {
  const probe = readbackFixture();
  const programs = new Map();
  if (ownPresent) programs.set(probe.native.storageAddress, () => probe.native);
  const state = {
    rows: includeOwnInList && ownPresent ? [listRow(probe.native.storageAddress, probe.native.programName)] : [],
    searchOverride: null,
    programs,
    sends: 0,
    signatures: 0,
  };
  const journal = createInMemoryDemosSr2Journal(retainedNativeAddress === undefined ? [] : [{
    planId: 'TEST-retained-plan',
    scope: canonicalize([RPC_ORIGIN, DEMOS_SR2_FIXTURE_CHAIN_IDENTITY]),
    logicalAddress: probe.logicalAddress,
    writer: seller.claim,
    nativeAddress: retainedNativeAddress,
    stage: 'verified',
    authorizationProfile: 'embedded-storage-anchor-create',
    authorizationMessage: probe.signed.hash,
    authorizedTransaction: probe.signed,
    envelopeHash: sha256Hex(canonicalize(probe.native.data)),
    hash: probe.native.metadata.contentHash,
    artifactKind: probe.native.metadata.artifactKind,
  }]);
  const f = readbackFixture({
    journal,
    adapter: adapterOptions,
    respond: async (url, init) => {
      const { pathname } = new URL(url);
      if (pathname.startsWith('/storage-program/')) {
        const address = pathname.slice('/storage-program/'.length);
        const handler = state.programs.get(address);
        if (!handler) return json({ success: false }, 404);
        const reply = await handler(init);
        return reply instanceof Response ? reply : json(reply);
      }
      const parsed = JSON.parse(init.body);
      if (parsed.method !== 'nodeCall') {
        state.sends += 1;
        throw new Error('unexpected write RPC');
      }
      const { message, data } = parsed.params[0];
      if (message === 'searchStoragePrograms') {
        if (state.searchOverride) {
          const reply = await state.searchOverride(data, init);
          return reply instanceof Response ? reply : json({ result: 200, response: reply, require_reply: false, extra: '' });
        }
        const offset = data.options?.offset ?? 0;
        const limit = data.options?.limit ?? 50;
        return json({ result: 200, response: state.rows.slice(offset, offset + limit), require_reply: false, extra: '' });
      }
      return undefined;
    },
  });
  return { ...f, world: state, probe };
}

function addUnreadableForeign(f, mode) {
  const addr = addressOf(1);
  f.world.rows.unshift(listRow(addr, f.native.programName));
  if (mode === 'error-500') {
    f.world.programs.set(addr, () => json({ error: 'internal' }, 500));
  } else if (mode === 'http-404') {
    f.world.programs.delete(addr);
  } else if (mode === 'malformed-json') {
    f.world.programs.set(addr, () => new Response('{not-json', {
      status: 200,
      headers: { 'content-type': 'application/json', 'x-dacs-simulation': 'fixture' },
    }));
  } else if (mode === 'oversized') {
    const oversized = JSON.stringify({ success: true, storageAddress: addr, owner: OTHER_OWNER, padding: 'x'.repeat(1024 * 1024 + 64) });
    f.world.programs.set(addr, () => new Response(oversized, {
      status: 200,
      headers: { 'content-type': 'application/json', 'x-dacs-simulation': 'fixture' },
    }));
  }
  return addr;
}

function addManyForeign(f, count) {
  const foreignRows = [];
  for (let i = 1; i <= count; i += 1) {
    const addr = addressOf(i);
    foreignRows.push(listRow(addr, f.native.programName));
    f.world.programs.set(addr, () => ({
      success: true,
      storageAddress: addr,
      owner: OTHER_OWNER,
      programName: f.native.programName,
      data: { other: i },
      metadata: { logicalAddress: 'dacs4:other' },
    }));
  }
  f.world.rows.unshift(...foreignRows);
}

const isUndecidedNotAbsent = (error) => error?.code === 'indeterminate' && error.observation !== 'name-index-miss';

test('known-address lookup returns present and absent-chain lookup stays undecided with 0 sends across unreadable, oversized and 400 foreign programs', async () => {
  const scenarios = [
    ['unreadable foreign (HTTP 500)', (f) => addUnreadableForeign(f, 'error-500')],
    ['unreadable foreign (HTTP 404)', (f) => addUnreadableForeign(f, 'http-404')],
    ['unreadable foreign (malformed JSON)', (f) => addUnreadableForeign(f, 'malformed-json')],
    ['oversized foreign (>1 MiB reply)', (f) => addUnreadableForeign(f, 'oversized')],
    ['400 foreign programs (8 full pages)', (f) => addManyForeign(f, 400)],
  ];

  for (const [label, populate] of scenarios) {
    // Supplied nativeAddress
    const fSupplied = createSellerNodeWorld();
    populate(fSupplied);
    const rSupplied = await fSupplied.adapter.read(fSupplied.logicalAddress, {
      expectedWriter: seller.claim,
      nativeAddress: fSupplied.native.storageAddress,
    });
    assert.equal(rSupplied.status, 'present', `nativeAddress: ${label}`);

    // Signed projection (content.to)
    const fProj = createSellerNodeWorld();
    populate(fProj);
    const rProj = await fProj.adapter.read(fProj.logicalAddress, {
      expectedWriter: seller.claim,
      signedProjection: fProj.signed,
    });
    assert.equal(rProj.status, 'present', `signedProjection: ${label}`);

    // Retained plan address
    const fRetained = createSellerNodeWorld({ retainedNativeAddress: fSupplied.native.storageAddress });
    populate(fRetained);
    const rRetained = await fRetained.adapter.read(fRetained.logicalAddress, { expectedWriter: seller.claim });
    assert.equal(rRetained.status, 'present', `retained: ${label}`);

    // Receipt recheck (receipt.nativeAddress)
    const fRecheck = createSellerNodeWorld();
    populate(fRecheck);
    const rRecheck = await fRecheck.adapter.recheck(rSupplied.receipt, { expectedWriter: seller.claim });
    assert.equal(rRecheck.status, 'present', `recheck: ${label}`);

    // Without an own record: undecided (never name-index-miss), 0 signatures, 0 sends.
    const fNone = createSellerNodeWorld({ includeOwnInList: false, ownPresent: false });
    populate(fNone);
    await assert.rejects(
      fNone.adapter.read(fNone.logicalAddress, { expectedWriter: seller.claim }),
      isUndecidedNotAbsent,
      `no own: ${label}`,
    );
    assert.equal(fNone.world.signatures, 0, `0 signatures: ${label}`);
    assert.equal(fNone.world.sends, 0, `0 sends: ${label}`);
  }
});

test('unknown-address lookup returns present past unreadable or oversized foreign programs and stays undecided past the candidate limit', async () => {
  for (const mode of ['error-500', 'http-404', 'malformed-json', 'oversized']) {
    const f = createSellerNodeWorld();
    addUnreadableForeign(f, mode);
    const result = await f.adapter.read(f.logicalAddress, { expectedWriter: seller.claim });
    assert.equal(result.status, 'present', `unknown address with ${mode}`);
  }

  const fMany = createSellerNodeWorld();
  addManyForeign(fMany, 400);
  await assert.rejects(
    fMany.adapter.read(fMany.logicalAddress, { expectedWriter: seller.claim }),
    isUndecidedNotAbsent,
    'unknown address with 400 foreign rows stays undecided',
  );
});

test('foreign programs with readable other owner are skipped regardless of data, metadata, name or in-limit size, proving absence when no own record exists', async () => {
  const hugeData = { payload: 'x'.repeat(200 * 1024) };
  const cases = [
    ['missing data', (addr, name) => ({ success: true, storageAddress: addr, owner: OTHER_OWNER, programName: name, metadata: {} })],
    ['missing metadata', (addr, name) => ({ success: true, storageAddress: addr, owner: OTHER_OWNER, programName: name, data: {} })],
    ['wrong programName', (addr) => ({ success: true, storageAddress: addr, owner: OTHER_OWNER, programName: 'other-program-name', data: {}, metadata: {} })],
    ['huge data fitting answer', (addr, name) => ({ success: true, storageAddress: addr, owner: OTHER_OWNER, programName: name, data: hugeData, metadata: {} })],
  ];

  for (const [label, buildForeign] of cases) {
    const f = createSellerNodeWorld({ includeOwnInList: false, ownPresent: false });
    const addr = addressOf(9);
    f.world.rows = [listRow(addr, f.native.programName)];
    f.world.programs.set(addr, () => buildForeign(addr, f.native.programName));
    // Seller reports a cleanly completed index with no own record as name-index-miss.
    await assert.rejects(
      f.adapter.read(f.logicalAddress, { expectedWriter: seller.claim }),
      (error) => error?.code === 'indeterminate' && error.observation === 'name-index-miss',
      `clean miss: ${label}`,
    );
  }
});

test('a name-index miss needs every listed program read: a row with another name leaves the read undecided', async () => {
  for (const [label, names, miss] of [['32 rows of the name', Array(32).fill(null), true], ['a row with another name', [null, 'another-name'], false]]) {
    const f = createSellerNodeWorld({ includeOwnInList: false, ownPresent: false });
    addManyForeign(f, names.length);
    f.world.rows.forEach((row, index) => { row.programName = names[index] ?? row.programName; });
    await assert.rejects(f.adapter.read(f.logicalAddress, { expectedWriter: seller.claim }),
      (error) => error?.code === 'indeterminate' && error.observation === (miss ? 'name-index-miss' : undefined), label);
  }
});

test('malformed row, 51-row page and unreadable list return present with a known own record and undecided without one', async () => {
  const cases = [
    ['malformed row', () => [{ storageAddress: 'bad-address', programName: 42 }]],
    ['page of 51 rows', (name) => Array.from({ length: 51 }, (_, i) => listRow(addressOf(i + 1), name))],
    ['unreadable list (HTTP 503)', () => json({ error: 'unavailable' }, 503)],
  ];

  for (const [label, override] of cases) {
    const fKnown = createSellerNodeWorld();
    fKnown.world.searchOverride = () => override(fKnown.native.programName);
    const present = await fKnown.adapter.read(fKnown.logicalAddress, {
      expectedWriter: seller.claim,
      nativeAddress: fKnown.native.storageAddress,
    });
    assert.equal(present.status, 'present', `known own: ${label}`);

    const fNone = createSellerNodeWorld({ includeOwnInList: false, ownPresent: false });
    fNone.world.searchOverride = () => override(fNone.native.programName);
    await assert.rejects(
      fNone.adapter.read(fNone.logicalAddress, { expectedWriter: seller.claim }),
      isUndecidedNotAbsent,
      `without own: ${label}`,
    );
  }
});

// A reply that throws `error` when its status is read; the source passes that error on as it is.
const brokenReply = (error) => Object.defineProperty(json({}), 'status', { get() { throw error; } });
// An error that throws `fault` when its message is read, so `fault` itself is what the read ends with.
const unreadableMessage = (fault) => Object.defineProperty(new Error(), 'message', { get() { throw fault; } });
const causes = (error) => { const chain = []; for (let at = error?.cause; at instanceof Error && chain.length < 6; at = at.cause) chain.push(at); return chain; };

test('a failed read at the known address and a failed list read each end undecided, keep the error object as cause and take no code from it', async (t) => {
  for (const place of ['known address', 'list']) for (const shape of ['wrapped by the source read', 'thrown past the source read']) await t.test(`${place}, ${shape}`, async () => {
    const fault = Object.assign(new Error('TEST source fault'), { code: 'invalid', observation: 'name-index-miss' });
    const thrown = shape === 'wrapped by the source read' ? fault : unreadableMessage(fault);
    const f = createSellerNodeWorld({ includeOwnInList: false, ownPresent: false });
    let listReads = 0;
    f.world.searchOverride = () => { listReads += 1; return place === 'list' ? brokenReply(thrown) : []; };
    if (place !== 'list') f.world.programs.set(f.native.storageAddress, () => brokenReply(thrown));
    await assert.rejects(
      f.adapter.read(f.logicalAddress, { expectedWriter: seller.claim, ...(place === 'list' ? {} : { nativeAddress: f.native.storageAddress }) }),
      (error) => isUndecidedNotAbsent(error) && causes(error).includes(fault),
    );
    assert.equal(listReads, 1, 'one list read');
  });
});

test('a failed list read does not stop the lookup of a known own record: the answer is that record', async () => {
  const f = createSellerNodeWorld({ retainedNativeAddress: readbackFixture().native.storageAddress });
  let listReads = 0;
  f.world.searchOverride = () => { listReads += 1; return brokenReply(new Error('TEST list fault')); };
  const answer = await f.adapter.read(f.logicalAddress, { expectedWriter: seller.claim });
  assert.equal(answer.status, 'present');
  assert.deepEqual(answer.artifact, f.artifact);
  assert.deepEqual([answer.receipt.nativeAddress, answer.receipt.transactionRef.value, answer.receipt.writer], [f.native.storageAddress, f.signed.hash, seller.claim]);
  assert.equal(listReads, 1, 'the list is read once and fails');
});

// The seller's artifact anchor and lookup over the client's durable journals and source transport. The node and the wallet's signer are
// stand-ins: the node includes each CREATE it takes, serves none of their programs while `hidden`, and fails its list read with `listFault`.
async function sellerWalletWorld(t) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-owner-first-')));
  const [sourceJournal, journal] = ['source', 'artifacts'].map((name) => openDurableWalletJournal({ path: join(directory, `${name}.sqlite`), mode: 'create' }));
  const { network, chainIdentity } = TP1_APPROVED_IDENTITY_RECORD, now = () => NOW;
  const expected = { network, chainIdentity, pinVersion: 'TEST-pin', endpoint: 'https://rpc.invalid/', transportAuthority: 'TEST-owner' };
  const context = { network, endpoint: expected.endpoint, transportAuthority: expected.transportAuthority, connectionId: 'TEST-connection' };
  const node = { nonce: 6, taken: [], signatures: 0, hidden: false, listFault: null };
  const answer = (value) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
  const fetchImpl = async (url, { body } = {}) => {
    const shown = node.hidden ? [] : node.taken;
    if (!body) {
      const tx = shown.find(({ content }) => new URL(url).pathname === `/storage-program/${content.to}`);
      return answer(tx ? nodeStorageAnswer(tx) : { success: false });
    }
    const { message, data } = JSON.parse(body).params[0], tx = node.taken.find(({ hash }) => hash === data?.hash);
    if (message === 'searchStoragePrograms' && node.listFault) throw node.listFault;
    const response = {
      getAddressNonce: () => node.nonce,
      getNetworkInfo: () => ({ forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } } }),
      searchStoragePrograms: () => shown.filter(({ content }) => content.data[1].programName === data.query).map(({ content }) => listRow(content.to, content.data[1].programName)),
      getTransactionStatus: () => (tx ? { state: 'included', blockNumber: 7 } : { state: 'unknown' }),
      getTxByHash: () => (tx ? { ...tx, status: 'confirmed', blockNumber: 7 } : null),
      getBlockByNumber: () => (data.blockNumber === 0 ? { number: 0, status: 'confirmed', hash: chainIdentity, content: {} } : { number: 7, status: 'confirmed', hash: 'b'.repeat(64),
        content: { timestamp: NOW / 1000, ordered_transactions: node.taken.map(({ hash }) => hash) }, validation_data: { TEST: 'single-node-observation', chainIdentity } }),
    }[message];
    if (!response) throw new Error(`TEST unexpected node call ${message}`);
    return answer({ result: 200, response: response(), require_reply: false, extra: null });
  };
  const source = createDevnetDemoTransport({ boundary: readOnlyBoundary, expected, journal: sourceJournal, now, fetchImpl,
    transportOwner: { getContext: () => ({ ...context }), acquireConnectionFence: async () => ({ context: { ...context }, release() {} }) },
    settlementPublication: { policy: DEVNET_SETTLEMENT_POLICY, artifactKind: 'SettlementEvidence', authority: 'TEST-settlement', phase: 'pay-dem', railId: 'demos-native:DEM', phaseIndex: 2 },
    deliveryPublication: { policy: DEVNET_DELIVERY_POLICY, artifactKind: 'Deliverable', authority: 'TEST-delivery', phase: 'deliver-storage-program', phaseIndex: 3 },
    demoArtifactPublication: { policy: DEVNET_DEMO_ARTIFACT_POLICY, authority: 'TEST-RUN-owner-first-0001', artifactKinds: [...DEVNET_DEMO_ARTIFACT_TYPES] } });
  t.after(() => { source.close(); sourceJournal.close(); journal.close(); rmSync(directory, { recursive: true, force: true }); });
  const identity = { binding: { profile: { chainIdentity }, localDigest: 'TEST-local' }, observeIdentity: async () => chainIdentity };
  // The wallet signs the approved CREATE and keeps it in the source's lane and history and in the anchor's journal before the node takes it.
  const walletFactory = ({ anchorJournal }) => ({ getPublicAccount: () => ({ address: seller.address }), getWriteProfile: () => ({ demoArtifactPublication: { policy: DEVNET_DEMO_ARTIFACT_POLICY } }),
    approveAhead: async () => ({ approval: { revision: () => 'TEST-approval', release: async () => {} } }),
    request: async ({ params: [{ transaction }] }) => {
      const { content } = sdkSignedCandidate(transaction), hash = sha256Hex(JSON.stringify(content));
      node.signatures += 1;
      const signedTransaction = { hash, content, signature: { type: 'ed25519', data: `0x${seller.signBytes(Buffer.from(hash)).toString('hex')}` } };
      const record = { stage: 'broadcast-started', hash, nonce: content.nonce, signedTransaction, networkBinding: await source.observeBinding() };
      for (const key of [nativeWalletLaneKey(source.pins, seller.address), `devnet/native-transfer/${hash}`]) await sourceJournal.put(key, record);
      await anchorJournal.put(seller.address, record);
      node.taken.push(signedTransaction);
      node.nonce = content.nonce;
      return { success: true, data: { hash } };
    } });
  const anchor = withPassDefaults(createDevnetDemoArtifactAnchor({ sourceCapability: source, journal, walletFactory, network, signer: { claim: seller.claim, sign: seller.signBytes }, now, ...identity,
    buyerAccess: createOperatorBuyerAccess({ openBuyerAccess: false, custodyBuyer: buyer.claim, buyerForJob: () => buyer.address }),
    runCreate: passThroughRunCreate, stopped: () => false, qualify: async () => 'TEST-generation', withheldReopen: unreachableReopen() }));
  const { artifact } = await anchorFixture({ now });
  return {
    node,
    publish: async (jobId) => anchor.publish({ logicalAddress: finalityCommitmentAddress(jobId), artifact: await artifact(jobId), artifactKind: 'FinalityCommitmentRecord' }),
    lookup: createDemosSr2Adapter({ rpcUrl: expected.endpoint, journal: createInMemoryDemosSr2Journal(), sourceCapability: source, ownWriter: seller.claim, now, ...identity }),
    rows: async () => [await sourceJournal.entries(), await journal.entries()],
  };
}

test('a failed list read without an own record is undecided with its error as cause and the wallet stays held: the next write is refused, nothing is signed or sent and no saved row changes', async (t) => {
  const w = await sellerWalletWorld(t), fault = new Error('TEST list fault');
  // The wallet's first CREATE is included and the node does not serve its program.
  w.node.hidden = true;
  await assert.rejects(w.publish(JOB), { code: 'readback_unverified' });
  const rows = await w.rows(), effects = () => [w.node.signatures, w.node.taken.length];
  assert.deepEqual(effects(), [1, 1]);

  w.node.listFault = fault;
  await assert.rejects(w.lookup.read(finalityCommitmentAddress(JOB), { expectedWriter: seller.claim }),
    (error) => isUndecidedNotAbsent(error) && causes(error).includes(fault));
  await assert.rejects(w.publish(NEXT_JOB), { code: 'readback_unverified' });
  assert.deepEqual(effects(), [1, 1]);
  assert.deepEqual(await w.rows(), rows);

  // Once the node serves the first program and its list, the wallet is free for the next write.
  Object.assign(w.node, { hidden: false, listFault: null });
  assert.equal((await w.publish(NEXT_JOB)).status, 'present');
  assert.deepEqual(effects(), [2, 2]);
});

test('non-canonical or missing owner never proves absence', async () => {
  const badOwners = [
    ['missing owner', undefined],
    ['non-string owner (number)', 12345],
    ['non-string owner (null)', null],
    ['uppercase foreign owner', `0x${'AA'.repeat(32)}`],
    ['foreign owner without 0x', '22'.repeat(32)],
    ['own owner in uppercase', `0x${seller.address.slice(2).toUpperCase()}`],
    ['own owner without 0x', seller.address.slice(2)],
    ['own owner with uppercase 0X', `0X${seller.address.slice(2)}`],
  ];

  for (const [label, owner] of badOwners) {
    const f = createSellerNodeWorld({ includeOwnInList: false, ownPresent: false });
    const addr = addressOf(12);
    f.world.rows = [listRow(addr, f.native.programName)];
    f.world.programs.set(addr, () => {
      const answer = {
        success: true,
        storageAddress: addr,
        programName: f.native.programName,
        data: {},
        metadata: { logicalAddress: 'dacs4:other' },
      };
      if (owner !== undefined) answer.owner = owner;
      return answer;
    });
    await assert.rejects(
      f.adapter.read(f.logicalAddress, { expectedWriter: seller.claim }),
      isUndecidedNotAbsent,
      `never name-index-miss: ${label}`,
    );
  }
});

test('two readable own records refuse with multiple-owned both with and without a known address', async () => {
  for (const withKnown of [true, false]) {
    const f = createSellerNodeWorld();
    const twinAddr = addressOf(77);
    f.world.rows.unshift(listRow(twinAddr, f.native.programName));
    f.world.programs.set(twinAddr, () => ({ ...structuredClone(f.native), storageAddress: twinAddr }));
    await assert.rejects(
      f.adapter.read(f.logicalAddress, {
        expectedWriter: seller.claim,
        ...(withKnown ? { nativeAddress: f.native.storageAddress } : {}),
      }),
      { code: 'indeterminate', message: /multiple programs belong to this logical address and writer/ },
      `withKnown=${withKnown}`,
    );
  }
});

test('a failed read of the known address is the answer when the list names another own program: the receipt check stays indeterminate', async () => {
  const sound = createSellerNodeWorld(), { receipt } = await sound.adapter.read(sound.logicalAddress, { expectedWriter: seller.claim });
  for (const [label, reply] of [['HTTP 500', () => json({}, 500)], ['a malformed reply', () => json({ success: true })]]) {
    const f = createSellerNodeWorld({ includeOwnInList: false }), twin = addressOf(77), known = f.native.storageAddress;
    f.world.rows = [listRow(twin, f.native.programName)];
    f.world.programs.set(twin, () => ({ ...structuredClone(f.native), storageAddress: twin }));
    f.world.programs.set(known, reply);
    await assert.rejects(f.adapter.read(f.logicalAddress, { expectedWriter: seller.claim, nativeAddress: known }),
      (error) => error?.code === 'indeterminate' && error.observation === undefined, `read: ${label}`);
    assert.equal(await f.adapter.verifyReceipt({ receipt, logicalAddress: f.logicalAddress, artifact: f.artifact, expectedWriter: seller.claim, artifactKind: f.native.metadata.artifactKind }),
      'indeterminate', `verifyReceipt: ${label}`);
  }
});

test('a failed read of the known address is no miss when a listed program answers 404', async () => {
  const f = createSellerNodeWorld({ includeOwnInList: false }), known = f.native.storageAddress;
  addUnreadableForeign(f, 'http-404');
  f.world.programs.set(known, () => json({}, 500));
  await assert.rejects(f.adapter.read(f.logicalAddress, { expectedWriter: seller.claim, nativeAddress: known }),
    (error) => error?.code === 'indeterminate' && error.observation === undefined && /500/.test(error.message));
});

test('a deadline expiring while reading foreign programs preserves a known own record, while caller cancellation ends the read', async () => {
  // Deadline passes while foreign program stalls -> present.
  const fDeadline = createSellerNodeWorld({ adapterOptions: { timeoutMs: 40 } });
  const stalledAddr = addressOf(55);
  fDeadline.world.rows.unshift(listRow(stalledAddr, fDeadline.native.programName));
  fDeadline.world.programs.set(stalledAddr, () => new Promise(() => {}));
  const present = await fDeadline.adapter.read(fDeadline.logicalAddress, {
    expectedWriter: seller.claim,
    nativeAddress: fDeadline.native.storageAddress,
  });
  assert.equal(present.status, 'present');

  // Caller cancels while foreign program stalls -> cancellation reason.
  const fCancel = createSellerNodeWorld({ adapterOptions: { timeoutMs: 5000 } });
  fCancel.world.rows.unshift(listRow(stalledAddr, fCancel.native.programName));
  const cancelController = new AbortController();
  const cancelReason = new Error('caller-cancelled-lookup');
  fCancel.world.programs.set(stalledAddr, () => {
    setTimeout(() => cancelController.abort(cancelReason), 10);
    return new Promise(() => {});
  });
  await assert.rejects(
    fCancel.adapter.read(fCancel.logicalAddress, {
      expectedWriter: seller.claim,
      nativeAddress: fCancel.native.storageAddress,
      signal: cancelController.signal,
    }),
    (error) => error === cancelReason,
  );
});
