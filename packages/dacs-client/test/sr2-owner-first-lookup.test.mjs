// Owner-first storage-program lookup on the client SR-2 adapter: known addresses are read before the name index,
// each candidate's exact owner is checked before its payload, and unresolved lookups never report absence.
import { ordersForReview } from './helpers/order-review.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { canonicalize } from '@kynesyslabs/dacs';
import { createDevnetAgreementTransport, DEVNET_AGREEMENT_KIND, DEVNET_AGREEMENT_PROFILE } from '../src/wallet/devnet-native-transport.mjs';
import {
  createDemosSr2Adapter, createInMemoryDemosSr2Journal, demosSr2LookupCause, DENIED_UNSIGNED,
} from '../src/dacs/demos-sr2-adapter.mjs';
import { createAuthenticatedReceiptReader } from '../src/dacs/sr2-receipts.mjs';
import { readOnlyBoundary } from './helpers/read-only-boundary.mjs';
import { nodeInclusionAnswer, nodeStorageAnswer } from '../../../test/helpers/node-transaction-answer.mjs';
import { agreementCreateWorld } from './helpers/agreement-create-world.mjs';
import { buildNativeTransferPayload } from '../src/dacs/wallet-transactions.mjs';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/sr2-public-creates.json', import.meta.url)));
const NOW = 1790000020000;
const NETWORK_INFO = {
  forks: {
    osDenomination: { activationHeight: 0, activated: true, currentHeight: 9 },
    signatureDomain: { activationHeight: null, activated: false, currentHeight: 9 },
  },
};
const OTHER_OWNER = `0x${'22'.repeat(32)}`;
const WRITER = `did:demos:agent:${fixture.owner.slice(2)}`;
const clone = (value) => structuredClone(value);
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

function createNodeWorld({ includeOwnInList = true, ownPresent = true } = {}) {
  const projection = clone(fixture.valid);
  const op = projection.content.data[1];
  const ownNative = {
    ...nodeStorageAnswer(projection, { owner: fixture.owner }),
    createdByTx: projection.hash,
    interactionTxs: [projection.hash],
  };
  const tx = { ...clone(projection), status: 'confirmed', blockNumber: 7 };
  const block = {
    number: 7,
    status: 'confirmed',
    hash: 'a'.repeat(64),
    content: { timestamp: 1790000010, ordered_transactions: [projection.hash] },
    validation_data: { TEST: 'single-node-observation', chainIdentity: fixture.pins.chainIdentity },
  };
  const programs = new Map();
  if (ownPresent) programs.set(op.storageAddress, () => ownNative);
  // Newest-first list rows (no owner field, matching node searchStoragePrograms output).
  const state = {
    rows: includeOwnInList && ownPresent ? [listRow(op.storageAddress, op.programName)] : [],
    searchOverride: null,
    programs,
    calls: [],
    sends: 0,
    signatures: 0,
    nonceReads: 0,
    ownerReads: 0,
  };
  const fetchImpl = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : null;
    if (!body) {
      const address = new URL(url).pathname.split('/storage-program/')[1];
      state.calls.push({ kind: 'program', address });
      const handler = state.programs.get(address);
      if (!handler) return new Response(JSON.stringify({ success: false }), { status: 404, headers: { 'content-type': 'application/json' } });
      const reply = await handler(options);
      if (reply instanceof Response) return reply;
      return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const call = body.params?.[0];
    if (body.method !== 'nodeCall') {
      state.sends += 1;
      throw new Error('unexpected write RPC');
    }
    const { message, data } = call;
    state.calls.push({ kind: 'rpc', message, data });
    let value;
    if (message === 'getBlockByNumber') {
      value = data.blockNumber === 0
        ? { number: 0, status: 'confirmed', hash: fixture.pins.chainIdentity, content: {} }
        : block;
    } else if (message === 'getStorageProgramsByOwner') {
      state.ownerReads += 1;
      if (state.ownerRows) return Response.json({ result: 200, response: state.ownerRows.slice(data.offset, data.offset + data.limit) });
      return Response.json({ result: 404, response: 'Unknown method getStorageProgramsByOwner' });
    } else if (message === 'searchStoragePrograms') {
      if (state.searchOverride) {
        const reply = await state.searchOverride(data, options);
        if (reply instanceof Response) return reply;
        value = reply;
      } else {
        const offset = data.options?.offset ?? 0;
        const limit = data.options?.limit ?? 50;
        value = state.rows.slice(offset, offset + limit);
      }
    } else if (message === 'getTxByHash') {
      value = tx;
    } else if (message === 'getTransactionStatus') {
      value = nodeInclusionAnswer(tx);
    } else if (message === 'getNetworkInfo') {
      value = NETWORK_INFO;
    } else if (message === 'getAddressNonce') {
      state.nonceReads += 1;
      value = 0;
    } else {
      state.sends += 1;
      throw new Error(`unexpected nodeCall ${message}`);
    }
    return new Response(JSON.stringify({ result: 200, response: value, require_reply: false, extra: '' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const context = {
    network: fixture.pins.network,
    endpoint: fixture.pins.endpoint,
    transportAuthority: fixture.pins.transportAuthority,
    connectionId: 'TEST-connection',
  };
  const source = createDevnetAgreementTransport({
    boundary: readOnlyBoundary,
    expected: fixture.pins,
    now: () => NOW,
    fetchImpl,
    journal: {
      get: async () => null,
      put: async () => { throw new Error('write forbidden'); },
      entries: async () => [],
      withWalletLock: (_key, work) => work(),
    },
    transportOwner: {
      getContext: () => ({ ...context }),
      acquireConnectionFence: () => ({ context: { ...context }, release() {} }),
    },
  });
  const scope = canonicalize([new URL(fixture.pins.endpoint).origin, fixture.pins.chainIdentity, source.transportBinding.bindingId]);
  const retainedRecord = (overrides = {}) => ({
    planId: 'TEST-retained-plan',
    scope,
    logicalAddress: fixture.logical,
    writer: WRITER,
    owner: fixture.owner,
    programName: op.programName,
    nativeAddress: op.storageAddress,
    nonce: 1,
    payload: { content: clone(projection.content) },
    authorizationProfile: 'embedded-storage-anchor-create',
    authorizationMessage: projection.hash,
    authorizedTransaction: clone(projection),
    envelopeHash: op.metadata.envelopeHash,
    hash: op.metadata.contentHash,
    artifactKind: op.metadata.artifactKind,
    stage: 'verified',
    ...overrides,
  });
  const adapter = (opts = {}) => createDemosSr2Adapter({
    rpcUrl: fixture.pins.endpoint,
    sourceCapability: source,
    journal: opts.journal ?? createInMemoryDemosSr2Journal(),
    now: () => NOW,
    ...opts,
  });
  const reader = (opts = {}) => createAuthenticatedReceiptReader({
    rpcUrl: fixture.pins.endpoint,
    sourceCapability: source,
    now: () => NOW,
    ...opts,
  });
  return { state, projection, op, ownNative, source, retainedRecord, adapter, reader };
}

function addUnreadableForeign(w, mode) {
  const addr = addressOf(1);
  w.state.rows.unshift(listRow(addr, w.op.programName));
  if (mode === 'error-500') {
    w.state.programs.set(addr, () => new Response(JSON.stringify({ error: 'internal' }), { status: 500, headers: { 'content-type': 'application/json' } }));
  } else if (mode === 'http-404') {
    w.state.programs.delete(addr);
  } else if (mode === 'malformed-json') {
    w.state.programs.set(addr, () => new Response('{not-json', { status: 200, headers: { 'content-type': 'application/json' } }));
  } else if (mode === 'oversized') {
    const oversized = JSON.stringify({ success: true, storageAddress: addr, owner: OTHER_OWNER, padding: 'x'.repeat(1024 * 1024 + 64) });
    w.state.programs.set(addr, () => new Response(oversized, { status: 200, headers: { 'content-type': 'application/json' } }));
  }
  return addr;
}

function addManyForeign(w, count) {
  const foreignRows = [];
  for (let i = 1; i <= count; i += 1) {
    const addr = addressOf(i);
    foreignRows.push(listRow(addr, w.op.programName));
    w.state.programs.set(addr, () => ({
      success: true,
      storageAddress: addr,
      owner: OTHER_OWNER,
      programName: w.op.programName,
      data: { other: i },
      metadata: { logicalAddress: 'dacs3:other' },
    }));
  }
  w.state.rows.unshift(...foreignRows);
}

const UNDECIDED_CODES = new Set(['indeterminate', 'source-read-over-limit', 'source-read-timeout']);

test('known-address lookup returns present and absent-chain lookup stays undecided with 0 writes across unreadable, oversized and 400 foreign programs', async () => {
  const scenarios = [
    ['unreadable foreign (HTTP 500)', (w) => addUnreadableForeign(w, 'error-500')],
    ['unreadable foreign (HTTP 404)', (w) => addUnreadableForeign(w, 'http-404')],
    ['unreadable foreign (malformed JSON)', (w) => addUnreadableForeign(w, 'malformed-json')],
    ['oversized foreign (>1 MiB reply)', (w) => addUnreadableForeign(w, 'oversized')],
    ['400 foreign programs (8 full pages)', (w) => addManyForeign(w, 400)],
  ];

  for (const [label, populate] of scenarios) {
    // Own record at a known address: signedProjection.content.to (adapter and public reader), retained plan, receipt recheck.
    const wProj = createNodeWorld();
    populate(wProj);
    const rProj = await wProj.adapter({ signal: new AbortController().signal }).read(fixture.logical, {
      expectedWriter: WRITER,
      signedProjection: wProj.projection,
    });
    assert.equal(rProj.status, 'present', `signedProjection: ${label}`);

    const wPublic = createNodeWorld();
    populate(wPublic);
    const rPublic = await wPublic.reader().read(fixture.logical, {
      expectedWriter: WRITER,
      signedProjection: wPublic.projection,
    });
    assert.equal(rPublic.status, 'present', `public reader: ${label}`);

    const wRetained = createNodeWorld();
    populate(wRetained);
    const rRetained = await wRetained.adapter({
      journal: createInMemoryDemosSr2Journal([wRetained.retainedRecord()]),
      signal: new AbortController().signal,
    }).read(fixture.logical, { expectedWriter: WRITER });
    assert.equal(rRetained.status, 'present', `retained: ${label}`);

    const wRecheck = createNodeWorld();
    populate(wRecheck);
    const rRecheck = await wRecheck.adapter({ signal: new AbortController().signal }).recheck(rProj.receipt, {
      expectedWriter: WRITER,
      signedProjection: wRecheck.projection,
    });
    assert.equal(rRecheck.status, 'present', `recheck receipt.nativeAddress: ${label}`);

    for (const w of [wProj, wPublic, wRetained, wRecheck]) assert.equal(w.state.ownerReads, 0, label);

    // Without an own record: undecided, 0 signatures, 0 sends, planWrite saves nothing.
    const wNone = createNodeWorld({ includeOwnInList: false, ownPresent: false });
    populate(wNone);
    const journal = createInMemoryDemosSr2Journal();
    const adapter = wNone.adapter({ journal, signal: new AbortController().signal });
    await assert.rejects(
      adapter.read(fixture.logical, { expectedWriter: WRITER }),
      (error) => UNDECIDED_CODES.has(error?.code),
      `no own read: ${label}`,
    );
    assert.equal(wNone.state.ownerReads, 1, label);
    await assert.rejects(
      adapter.planWrite({ logicalAddress: fixture.logical, artifact: clone(fixture.artifact), writer: WRITER, artifactKind: 'Agreement' }),
      (error) => UNDECIDED_CODES.has(error?.code),
      `no own planWrite: ${label}`,
    );
    assert.equal(wNone.state.ownerReads, 2, label);
    assert.equal(wNone.state.nonceReads, 0, `no nonce read when undecided: ${label}`);
    assert.equal((await journal.records()).length, 0, `no plan retained when undecided: ${label}`);
    assert.equal(wNone.state.signatures, 0, `0 signatures: ${label}`);
    assert.equal(wNone.state.sends, 0, `0 sends: ${label}`);
  }
});

test('unknown-address lookup returns present past unreadable or oversized foreign programs and stays undecided past the page limit', async () => {
  for (const mode of ['error-500', 'http-404', 'malformed-json', 'oversized']) {
    const w = createNodeWorld();
    addUnreadableForeign(w, mode);
    const result = await w.adapter({ signal: new AbortController().signal }).read(fixture.logical, { expectedWriter: WRITER });
    assert.equal(result.status, 'present', `unknown address with ${mode}`);
    assert.equal(w.state.ownerReads, 0, mode);
  }

  const wMany = createNodeWorld();
  addManyForeign(wMany, 400);
  await assert.rejects(
    wMany.adapter({ signal: new AbortController().signal }).read(fixture.logical, { expectedWriter: WRITER }),
    (error) => UNDECIDED_CODES.has(error?.code),
    'unknown address with 400 foreign rows stays undecided',
  );
  assert.equal(wMany.state.ownerReads, 1);
});

test('foreign programs with readable other owner are skipped regardless of data, metadata, name or in-limit size, proving absence when no own record exists', async () => {
  const hugeData = { payload: 'x'.repeat(200 * 1024) }; // > 64 KiB readArtifactMaxBytes, fits 1 MiB reply
  const cases = [
    ['missing data', (addr, name) => ({ success: true, storageAddress: addr, owner: OTHER_OWNER, programName: name, metadata: {} })],
    ['missing metadata', (addr, name) => ({ success: true, storageAddress: addr, owner: OTHER_OWNER, programName: name, data: {} })],
    ['wrong programName', (addr) => ({ success: true, storageAddress: addr, owner: OTHER_OWNER, programName: 'other-program-name', data: {}, metadata: {} })],
    ['huge data fitting answer', (addr, name) => ({ success: true, storageAddress: addr, owner: OTHER_OWNER, programName: name, data: hugeData, metadata: {} })],
  ];

  for (const [label, buildForeign] of cases) {
    const w = createNodeWorld({ includeOwnInList: false, ownPresent: false });
    const addr = addressOf(9);
    w.state.rows = [listRow(addr, w.op.programName)];
    w.state.programs.set(addr, () => buildForeign(addr, w.op.programName));

    const readResult = await w.adapter({ readArtifactMaxBytes: 65536, signal: new AbortController().signal }).read(fixture.logical, {
      expectedWriter: WRITER,
    });
    assert.equal(readResult.status, 'absent', `read absent: ${label}`);

    assert.equal(w.state.ownerReads, 0, label);

    // retireDeniedHandoff also proves absence using the same owner-first rule.
    const handoffJournal = createInMemoryDemosSr2Journal([w.retainedRecord({
      stage: 'handoff-issued',
      authorizedTransaction: undefined,
      authorizationMessage: undefined,
      nonce: 1,
    })]);
    const retired = await w.adapter({ journal: handoffJournal, readArtifactMaxBytes: 65536 }).retireDeniedHandoff({
      logicalAddress: fixture.logical,
      writer: WRITER,
      walletAddress: fixture.owner,
      provesUnsigned: async () => true,
    });
    assert.equal(retired.stage, DENIED_UNSIGNED, `retireDeniedHandoff: ${label}`);
    assert.equal(w.state.ownerReads, 0, label);
  }
});

test('a CREATE is planned only when every listed program was read and none is the wallet\'s own; a denied hold also needs at most 32 listed', async () => {
  const ownElsewhere = (w, address) => { w.state.programs.set(address, () => ({ ...clone(w.ownNative), storageAddress: address })); };
  const answers500 = (w, address) => { w.state.programs.set(address, () => new Response('{}', { status: 500, headers: { 'content-type': 'application/json' } })); };
  // Label, whether the hold ends, whether the CREATE is planned, the node's programs and any owner RPCs for planning.
  const cases = [
    ['32 others, all read', true, true, (w) => addManyForeign(w, 32)],
    ['33 others, all read', false, true, (w) => addManyForeign(w, 33)],
    ['399 others, all read', false, true, (w) => addManyForeign(w, 399)],
    ['400 others, the list cut off at its limit', false, false, (w) => addManyForeign(w, 400), 1],
    ['one unread among 5', false, false, (w) => { addManyForeign(w, 5); answers500(w, addressOf(3)); }, 1],
    ['one unread among 33', false, false, (w) => { addManyForeign(w, 33); answers500(w, addressOf(33)); }, 1],
    ['a row with another name that holds the own program', false, false, (w) => { w.state.rows = [listRow(addressOf(8), 'another-name')]; ownElsewhere(w, addressOf(8)); }],
    ['a row with another name that answers 500', false, false, (w) => { w.state.rows = [listRow(addressOf(8), 'another-name')]; answers500(w, addressOf(8)); }],
    ['the own program beside 32 others, all read', false, false, (w) => { addManyForeign(w, 32); w.state.rows.push(listRow(addressOf(88), w.op.programName)); ownElsewhere(w, addressOf(88)); }],
  ];
  for (const [label, holdEnds, planned, populate, ownerReads = 0] of cases) {
    const held = createNodeWorld({ includeOwnInList: false, ownPresent: false });
    populate(held);
    const journal = createInMemoryDemosSr2Journal([held.retainedRecord({ stage: 'handoff-issued', authorizedTransaction: undefined, authorizationMessage: undefined })]);
    const retire = held.adapter({ journal }).retireDeniedHandoff({ logicalAddress: fixture.logical, writer: WRITER, walletAddress: fixture.owner, provesUnsigned: async () => true });
    if (holdEnds) assert.equal((await retire).stage, DENIED_UNSIGNED, label);
    else await assert.rejects(retire, { code: 'indeterminate', message: 'the name index does not prove the program absent' }, label);
    assert.equal((await journal.records())[0].stage, holdEnds ? DENIED_UNSIGNED : 'handoff-issued', `hold: ${label}`);

    assert.equal(held.state.ownerReads, 0, label);
    if (label.startsWith('the own program')) continue;
    const free = createNodeWorld({ includeOwnInList: false, ownPresent: false }), plans = createInMemoryDemosSr2Journal();
    populate(free);
    const plan = free.adapter({ journal: plans }).planWrite({ logicalAddress: fixture.logical, artifact: clone(fixture.artifact), writer: WRITER, artifactKind: 'Agreement' });
    if (planned) assert.equal((await plan).stage, 'prepared', label);
    else await assert.rejects(plan, { code: 'indeterminate' }, label);
    assert.deepEqual([(await plans.records()).length, free.state.nonceReads, free.state.sends], planned ? [1, 1, 0] : [0, 0, 0], `CREATE: ${label}`);
    assert.equal(free.state.ownerReads, ownerReads, label);
    if (planned) assert.equal(free.state.calls.filter((call) => call.kind === 'program').length, free.state.rows.length, `every listed program read: ${label}`);
  }
});

test('an own program found only by the list beside one that was not read is present, ends no denied hold and allows no CREATE, whether or not the other one is the wallet\'s own', async () => {
  const unread = addressOf(7), worlds = [];
  const world = (other) => {
    const w = createNodeWorld();
    worlds.push(w);
    w.state.rows.unshift(listRow(unread, w.op.programName));
    w.state.programs.set(unread, other === 'unread' ? () => new Response('{}', { status: 500, headers: { 'content-type': 'application/json' } }) : () => ({ ...clone(w.ownNative), storageAddress: unread }));
    return w;
  };
  const plan = async (w, artifact) => {
    const journal = createInMemoryDemosSr2Journal(), adapter = w.adapter({ journal });
    const stage = await adapter.planWrite({ logicalAddress: fixture.logical, artifact, writer: WRITER, artifactKind: 'Agreement' }).then((planned) => planned.stage, (error) => error.code);
    return [stage, (await journal.records()).map((record) => record.stage), w.state.nonceReads, w.state.sends];
  };
  const hold = async (w) => {
    const journal = createInMemoryDemosSr2Journal([w.retainedRecord({ stage: 'handoff-issued', authorizedTransaction: undefined, authorizationMessage: undefined, nativeAddress: addressOf(99) })]);
    await assert.rejects(w.adapter({ journal }).retireDeniedHandoff({ logicalAddress: fixture.logical, writer: WRITER, walletAddress: fixture.owner, provesUnsigned: async () => true }),
      { code: 'indeterminate', message: 'the name index does not prove the program absent' });
    return (await journal.records())[0].stage;
  };

  assert.equal((await world('unread').adapter().read(fixture.logical, { expectedWriter: WRITER })).status, 'present');
  assert.equal(await hold(world('unread')), 'handoff-issued');
  // The record found is the plan for its own content; other content is refused. Neither chooses a nonce or sends anything.
  assert.deepEqual(await plan(world('unread'), clone(fixture.artifact)), ['verified', ['verified'], 0, 0]);
  assert.deepEqual(await plan(world('unread'), { ...clone(fixture.artifact), TEST: 'other content' }), ['conflict', [], 0, 0]);
  // Once the other one is read and is the wallet's own too, the answer is undecided and all of this stays refused.
  await assert.rejects(world('own').adapter().read(fixture.logical, { expectedWriter: WRITER }), { code: 'indeterminate' });
  assert.equal(await hold(world('own')), 'handoff-issued');
  assert.deepEqual(await plan(world('own'), clone(fixture.artifact)), ['indeterminate', [], 0, 0]);
  for (const w of worlds) assert.equal(w.state.ownerReads, 0);
});

test('malformed row, 51-row page and unreadable list return present with a known own record and undecided without one', async () => {
  const cases = [
    ['malformed row', () => [{ storageAddress: 'bad-address', programName: 42 }]],
    ['page of 51 rows', (name) => Array.from({ length: 51 }, (_, i) => listRow(addressOf(i + 1), name))],
    ['unreadable list (HTTP 503)', () => new Response('unavailable', { status: 503 })],
  ];

  for (const [label, override] of cases) {
    const wKnown = createNodeWorld();
    wKnown.state.searchOverride = () => override(wKnown.op.programName);
    const present = await wKnown.adapter({ signal: new AbortController().signal }).read(fixture.logical, {
      expectedWriter: WRITER,
      signedProjection: wKnown.projection,
    });
    assert.equal(present.status, 'present', `known own: ${label}`);

    const wNone = createNodeWorld({ includeOwnInList: false, ownPresent: false });
    wNone.state.searchOverride = () => override(wNone.op.programName);
    await assert.rejects(
      wNone.adapter({ signal: new AbortController().signal }).read(fixture.logical, { expectedWriter: WRITER }),
      (error) => UNDECIDED_CODES.has(error?.code),
      `without own: ${label}`,
    );
  }
});

// A reply that throws `error` when its status is read; the source passes that error on as it is.
const brokenReply = (error) => Object.defineProperty(new Response('{}', { headers: { 'content-type': 'application/json' } }), 'status', { get() { throw error; } });
// An error that throws `fault` when its code is read, so `fault` itself is what the read ends with.
const unreadableCode = (fault) => Object.defineProperty(new Error('TEST broken reply'), 'code', { get() { throw fault; } });
const causes = (error) => { const chain = []; for (let at = error?.cause; at instanceof Error && chain.length < 6; at = at.cause) chain.push(at); return chain; };

test('a failed read at the known address and a failed list read each end undecided, keep the error object as cause and take no code from it', async (t) => {
  for (const place of ['known address', 'list']) for (const shape of ['wrapped by the source read', 'thrown past the source read']) await t.test(`${place}, ${shape}`, async () => {
    const fault = Object.assign(new Error('TEST source fault'), { code: 'invalid', contradiction: true });
    const thrown = shape === 'wrapped by the source read' ? fault : unreadableCode(fault);
    const w = createNodeWorld({ includeOwnInList: false, ownPresent: false });
    if (place === 'list') w.state.searchOverride = () => brokenReply(thrown);
    else w.state.programs.set(w.op.storageAddress, () => brokenReply(thrown));
    await assert.rejects(
      w.adapter().read(fixture.logical, { expectedWriter: WRITER, ...(place === 'list' ? {} : { signedProjection: w.projection }) }),
      (error) => error?.code === 'indeterminate' && error.contradiction === undefined && causes(error).includes(fault),
    );
    assert.equal(w.state.calls.filter((call) => call.message === 'searchStoragePrograms').length, 1, 'one list read');
  });
});

test('a failed list read does not stop the lookup of a known own record: the answer is that record', async () => {
  const w = createNodeWorld();
  w.state.searchOverride = () => brokenReply(new Error('TEST list fault'));
  const answer = await w.adapter({ journal: createInMemoryDemosSr2Journal([w.retainedRecord()]) }).read(fixture.logical, { expectedWriter: WRITER });
  assert.equal(answer.status, 'present');
  assert.deepEqual(answer.artifact, w.ownNative.data);
  assert.deepEqual([answer.receipt.nativeAddress, answer.receipt.transactionRef.value, answer.receipt.writer], [w.op.storageAddress, w.projection.hash, WRITER]);
  assert.equal(w.state.calls.filter((call) => call.message === 'searchStoragePrograms').length, 1, 'the list is read once and fails');
});

test('a failed list read without an own record is undecided with its error as cause and keeps the wallet held: the next purchase is refused, nothing is signed or sent and no saved row changes', async (t) => {
  const { createDemosSr2WalletBridge } = await import('../src/dacs/demos-sr2-wallet-bridge.mjs');
  const w = agreementCreateWorld(t), first = w.purchase(), second = w.purchase(), fault = new Error('TEST list fault');
  // The wallet stops before it signs, so the issued plan holds the wallet and the chain has no record for it.
  w.at = (point) => { if (point === 'handoff') throw new Error('TEST wallet closed'); };
  await w.submit(first);
  w.at = undefined;
  const plan = await w.planOf(first), { network, endpoint } = w.source.pins;
  assert.equal(plan.stage, 'handoff-issued');
  const bridge = createDemosSr2WalletBridge({ rpcUrl: endpoint, network, journal: w.journal, sourceCapability: w.source, fetchImpl: w.node.fetch,
    walletFactory: () => ({ getPublicAccount: () => ({ address: w.buyer.address }), request: () => assert.fail('nothing is asked of the wallet'),
      getWriteProfile: () => ({ profile: DEVNET_AGREEMENT_PROFILE, network, transactionKinds: [DEVNET_AGREEMENT_KIND] }) }) });
  const release = () => bridge.retireDenied({ logicalAddress: plan.logicalAddress, artifact: plan.artifact, writer: plan.writer, artifactKind: plan.artifactKind });
  const undecided = (error) => error?.code === 'indeterminate' && causes(error).includes(fault);
  const rows = await w.journal.entries(), effects = () => [w.wallet.requests, w.node.broadcasts, w.node.created.length], before = effects();

  w.node.before = (name) => { if (name === 'searchStoragePrograms') throw fault; };
  await assert.rejects(bridge.read(plan.logicalAddress, { expectedWriter: plan.writer }), undecided, 'lookup');
  await assert.rejects(release(), undecided, 'release of the held plan');
  await w.submit(second);
  assert.equal(w.row(second).state.protocol.stage, 'agreement-signing');
  assert.equal(await w.planOf(second), undefined, 'the next purchase gets no plan');
  assert.deepEqual(effects(), before);
  assert.deepEqual(await w.journal.entries(), rows);

  // Once the list answers, the plan still holds the wallet until its absence is proven; then the next purchase goes through.
  w.node.before = undefined;
  const third = w.purchase();
  await w.submit(third);
  assert.match(w.row(third).state.protocol.attempts.at(-1).reason, /wallet-fenced/);
  assert.deepEqual(await w.journal.entries(), rows);
  assert.equal((await release()).stage, DENIED_UNSIGNED);
  await w.submit(third);
  assert.equal(w.row(third).state.protocol.stage, 'agreement-anchored');
});

test('retireDeniedHandoff refuses a failed list or program read as a marked source failure with its error, and keeps the plan', async () => {
  for (const place of ['list', 'program']) {
    const w = createNodeWorld({ includeOwnInList: false, ownPresent: false });
    const fault = Object.assign(new Error('TEST source fault'), { code: 'invalid' });
    if (place === 'list') w.state.searchOverride = () => brokenReply(fault);
    else {
      w.state.rows = [listRow(addressOf(9), w.op.programName)];
      w.state.programs.set(addressOf(9), () => brokenReply(fault));
    }
    const journal = createInMemoryDemosSr2Journal([w.retainedRecord({ stage: 'handoff-issued', authorizedTransaction: undefined, authorizationMessage: undefined })]);
    await assert.rejects(
      w.adapter({ journal }).retireDeniedHandoff({ logicalAddress: fixture.logical, writer: WRITER, walletAddress: fixture.owner, provesUnsigned: async () => true }),
      (error) => error?.code === 'indeterminate' && error.message === 'the name index does not prove the program absent' && demosSr2LookupCause(error) === fault,
      place,
    );
    assert.equal((await journal.records())[0].stage, 'handoff-issued', place);
    assert.equal(w.state.nonceReads, 0, place);
  }
});

test('non-canonical or missing owner never proves absence', async () => {
  const badOwners = [
    ['missing owner', undefined],
    ['non-string owner (number)', 12345],
    ['non-string owner (null)', null],
    ['uppercase foreign owner', `0x${'AA'.repeat(32)}`],
    ['foreign owner without 0x', '22'.repeat(32)],
    ['own owner in uppercase', `0x${fixture.owner.slice(2).toUpperCase()}`],
    ['own owner without 0x', fixture.owner.slice(2)],
    ['own owner with uppercase 0X', `0X${fixture.owner.slice(2)}`],
  ];

  for (const [label, owner] of badOwners) {
    const w = createNodeWorld({ includeOwnInList: false, ownPresent: false });
    const addr = addressOf(12);
    w.state.rows = [listRow(addr, w.op.programName)];
    w.state.programs.set(addr, () => {
      const answer = {
        success: true,
        storageAddress: addr,
        programName: w.op.programName,
        data: {},
        metadata: { logicalAddress: 'dacs3:other' },
      };
      if (owner !== undefined) answer.owner = owner;
      return answer;
    });
    await assert.rejects(
      w.adapter().read(fixture.logical, { expectedWriter: WRITER }),
      (error) => error?.code === 'indeterminate',
      `read undecided: ${label}`,
    );

    const handoffJournal = createInMemoryDemosSr2Journal([w.retainedRecord({
      stage: 'handoff-issued',
      authorizedTransaction: undefined,
      authorizationMessage: undefined,
      nonce: 1,
    })]);
    await assert.rejects(
      w.adapter({ journal: handoffJournal }).retireDeniedHandoff({
        logicalAddress: fixture.logical,
        writer: WRITER,
        walletAddress: fixture.owner,
        provesUnsigned: async () => true,
      }),
      (error) => error?.code === 'indeterminate',
      `retireDeniedHandoff undecided: ${label}`,
    );
  }
});

test('two readable own records refuse with multiple-owned both with and without a known address', async () => {
  for (const withKnown of [true, false]) {
    const w = createNodeWorld();
    const twinAddr = addressOf(77);
    w.state.rows.unshift(listRow(twinAddr, w.op.programName));
    w.state.programs.set(twinAddr, () => ({ ...clone(w.ownNative), storageAddress: twinAddr }));
    await assert.rejects(
      w.adapter().read(fixture.logical, {
        expectedWriter: WRITER,
        ...(withKnown ? { signedProjection: w.projection } : {}),
      }),
      { code: 'indeterminate', message: /multiple programs belong to this logical address and writer/ },
      `withKnown=${withKnown}`,
    );
  }
});

test('a failed read of the known address is the answer when the list names another own program', async () => {
  const sound = createNodeWorld(), { receipt } = await sound.adapter().read(fixture.logical, { expectedWriter: WRITER, signedProjection: sound.projection });
  for (const [label, reply] of [['HTTP 500', () => new Response('{}', { status: 500 })], ['HTTP 404', () => new Response('{}', { status: 404 })], ['a malformed reply', () => ({ success: true })]]) {
    const w = createNodeWorld({ includeOwnInList: false }), twin = addressOf(77);
    w.state.rows = [listRow(twin, w.op.programName)];
    w.state.programs.set(twin, () => ({ ...clone(w.ownNative), storageAddress: twin }));
    w.state.programs.set(w.op.storageAddress, reply);
    const options = { expectedWriter: WRITER, signedProjection: w.projection };
    await assert.rejects(w.adapter().read(fixture.logical, options), { code: 'indeterminate' }, `read: ${label}`);
    await assert.rejects(w.adapter().recheck(receipt, options), { code: 'indeterminate' }, `recheck: ${label}`);
    await assert.rejects(w.adapter({ journal: createInMemoryDemosSr2Journal([w.retainedRecord()]) }).read(fixture.logical, { expectedWriter: WRITER }), { code: 'indeterminate' }, `retained: ${label}`);
  }
});

test('a deadline expiring while reading foreign programs preserves a known own record, while caller cancellation ends the read', async () => {
  // Deadline passes while foreign program stalls -> present.
  const wDeadline = createNodeWorld();
  const stalledAddr = addressOf(55);
  wDeadline.state.rows.unshift(listRow(stalledAddr, wDeadline.op.programName));
  wDeadline.state.programs.set(stalledAddr, (options) => new Promise((_resolve, reject) => {
    const keepAlive = setTimeout(() => reject(new Error('deadline did not abort')), 2000);
    options.signal?.addEventListener('abort', () => { clearTimeout(keepAlive); reject(options.signal.reason); }, { once: true });
  }));
  const present = await wDeadline.adapter({
    timeoutMs: 40,
    signal: new AbortController().signal,
  }).read(fixture.logical, {
    expectedWriter: WRITER,
    signedProjection: wDeadline.projection,
  });
  assert.equal(present.status, 'present');

  // Caller cancels while foreign program stalls -> cancellation error.
  const wCancel = createNodeWorld();
  wCancel.state.rows.unshift(listRow(stalledAddr, wCancel.op.programName));
  const cancelController = new AbortController();
  const cancelReason = new Error('caller-cancelled-lookup');
  wCancel.state.programs.set(stalledAddr, (options) => new Promise((_resolve, reject) => {
    options.signal?.addEventListener('abort', () => reject(options.signal.reason), { once: true });
    setTimeout(() => cancelController.abort(cancelReason), 10);
  }));
  await assert.rejects(
    wCancel.adapter({ timeoutMs: 5000, signal: cancelController.signal }).read(fixture.logical, {
      expectedWriter: WRITER,
      signedProjection: wCancel.projection,
    }),
    (error) => error?.code === 'source-read-timeout' && demosSr2LookupCause(error) === cancelReason,
  );
});

test('beside a known own program at most 32 others are read, and the caller\'s deadline during those reads keeps it', async () => {
  const known = (w) => ({ expectedWriter: WRITER, signedProjection: w.projection });
  const programReads = (w) => w.state.calls.filter((call) => call.kind === 'program').map((call) => call.address);
  const many = createNodeWorld();
  addManyForeign(many, 120);
  assert.equal((await many.adapter().read(fixture.logical, known(many))).status, 'present');
  assert.deepEqual(programReads(many), [many.op.storageAddress, ...Array.from({ length: 32 }, (_, index) => addressOf(index + 1))]);
  many.state.programs.set(addressOf(32), () => ({ ...clone(many.ownNative), storageAddress: addressOf(32) }));
  await assert.rejects(many.adapter().read(fixture.logical, known(many)), { code: 'indeterminate', message: /multiple programs belong/ }, 'a second own program among the 32');

  // The deadline ends at the third of 120 foreign programs.
  for (const [label, options, present] of [['known address', known, true], ['no known address', () => ({ expectedWriter: WRITER }), false]]) {
    const w = createNodeWorld(), controller = new AbortController(), ended = new DOMException('TEST deadline', 'TimeoutError');
    addManyForeign(w, 120);
    w.state.programs.set(addressOf(3), () => { controller.abort(ended); return new Promise(() => {}); });
    const read = w.adapter({ signal: controller.signal }).read(fixture.logical, options(w));
    if (present) assert.deepEqual([(await read).status, (await read).receipt.nativeAddress], ['present', w.op.storageAddress], label);
    else await assert.rejects(read, (error) => error?.code === 'source-read-timeout' && demosSr2LookupCause(error) !== undefined, label);
    assert.equal(programReads(w).at(-1), addressOf(3), `${label}: nothing is read after the deadline`);
  }
});

test('full client purchase succeeds and frees the wallet when an unreadable foreign program shares the Agreement name, both live and after a restart', async (t) => {
  const STRANGER_ADDR = addressOf(0xdead);
  const injectUnreadableForeign = (w) => {
    const buyerCreate = w.node.created.find((tx) => tx.content.data?.[1]?.programName?.startsWith('dacs3%3Aagreement%3A'));
    assert.ok(buyerCreate, 'buyer Agreement CREATE is on chain');
    const programName = buyerCreate.content.data[1].programName;
    // Stranger's program appears newest-first in searchStoragePrograms and returns an unreadable answer on readback.
    w.node.created.unshift({
      hash: '0'.repeat(64),
      content: {
        from: null,
        to: STRANGER_ADDR,
        data: ['storageProgram', { programName, data: null, metadata: null }],
      },
    });
  };

  async function nextPurchase(w, first) {
    const { network, buyer, seller, price } = w.row(first).terms;
    const nonceFence = w.node.nonce, expectedNonce = nonceFence + 1;
    const payload = buildNativeTransferPayload({ from: buyer.wallet, to: seller.payee, amountOs: price.amountOs,
      nonce: expectedNonce, timestamp: Date.now(), encoding: 'os-string' });
    w.coordinates.save({ operationId: first, kind: 'dem-transfer', network, from: buyer.wallet, nonceFence, expectedNonce,
      target: seller.payee, amountOs: price.amountOs, payload });
    assert.deepEqual(await w.reachGuard(first), { offered: 'offered', guard: 'broadcast-accepted', issued: true });

    const next = w.purchase(), before = [w.wallet.requests, w.node.broadcasts];
    await assert.rejects(w.submit(next), { code: 'unresolved_payment' });
    assert.equal((await w.cancel(first)).cancelled, true);
    assert.equal(await w.source.nativeTransferCancelled(buyer.wallet, payload), true);
    await w.service.acknowledgePaidOrders({ operationId: next, token: w.ops.handoffTokenFor(next), operationIds: [first] }, ordersForReview(w, next));
    assert.deepEqual([w.wallet.requests, w.node.broadcasts], before);
    return next;
  }

  // Path 1: single run without restart.
  const w1 = agreementCreateWorld(t);
  const first1 = w1.purchase();
  w1.at = (point) => {
    if (point === 'broadcast') injectUnreadableForeign(w1);
  };
  await w1.submit(first1);
  assert.equal(w1.row(first1).state.protocol.stage, 'agreement-anchored', 'purchase continues past unreadable foreign program');
  assert.equal((await w1.planOf(first1)).stage, 'verified', 'Agreement plan reaches verified');
  w1.at = undefined;
  const second1 = await nextPurchase(w1, first1);
  await w1.submit(second1);
  assert.equal(w1.row(second1).state.protocol.stage, 'agreement-anchored', 'wallet is free for a later purchase');
  assert.deepEqual(await w1.reachGuard(second1), { offered: 'offered', guard: 'broadcast-accepted', issued: true });

  // Path 2: restart after the buyer's Agreement CREATE is on the chain.
  const w2 = agreementCreateWorld(t);
  const first2 = w2.purchase();
  w2.wallet.outcome = 'lost';
  w2.at = (point) => {
    if (point === 'broadcast') injectUnreadableForeign(w2);
  };
  await w2.submit(first2);
  assert.equal(w2.node.broadcasts, 1, 'buyer Agreement CREATE is on chain before restart');
  w2.reopen();
  w2.wallet.outcome = 'answers';
  w2.at = undefined;
  await w2.submit(first2);
  assert.equal(w2.node.broadcasts, 1, 'no second Agreement CREATE is broadcast after restart');
  assert.equal(w2.row(first2).state.protocol.stage, 'agreement-anchored', 'resumed purchase completes after restart');
  assert.equal((await w2.planOf(first2)).stage, 'verified', 'resumed Agreement plan reaches verified');
  const second2 = await nextPurchase(w2, first2);
  await w2.submit(second2);
  assert.equal(w2.row(second2).state.protocol.stage, 'agreement-anchored', 'wallet is free after restart');
  assert.deepEqual(await w2.reachGuard(second2), { offered: 'offered', guard: 'broadcast-accepted', issued: true });
});

test('after a failed namesake only the matching listed CREATE is authenticated, with no new nonce', async t => {
  const w = createNodeWorld({ includeOwnInList: false });
  t.after(() => w.source.close());
  addUnreadableForeign(w, 'error-500');
  w.state.ownerRows = [listRow(addressOf(2), 'other'), listRow(w.op.storageAddress, w.op.programName)];
  const journal = createInMemoryDemosSr2Journal(), adapter = w.adapter({ journal });
  const plan = () => adapter.planWrite({ logicalAddress: fixture.logical, artifact: clone(fixture.artifact), writer: WRITER, artifactKind: 'Agreement' });
  assert.equal((await plan()).stage, 'verified');
  assert.equal((await plan()).stage, 'verified');
  assert.equal(w.state.calls.filter(call => call.message === 'searchStoragePrograms').length, 1);
  assert.deepEqual(w.state.calls.filter(call => call.message === 'getStorageProgramsByOwner').map(call => call.data.offset), [0, 1, 2]);
  assert.deepEqual(w.state.calls.filter(call => call.kind === 'program').map(call => call.address), [addressOf(1), w.op.storageAddress]);
  assert.deepEqual([w.state.nonceReads, w.state.signatures, w.state.sends], [0, 0, 0]);
});
