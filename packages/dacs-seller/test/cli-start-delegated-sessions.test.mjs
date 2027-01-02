// `dacs-seller start` and the delegated sessions setting: with the `delegatedSessions` member in seller.json the host gets
// the key from the one fixed file in the data directory and serves the session routes; without it the host serves no session
// route. Every refusal at the key read happens before the lock and any store, and the start process zero-fills its own copy.
import { windowDeployment } from './helpers/asked-line-deployment.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';
import { callbackSink, fixtureIdentity, hostStarts, routeAnswer, runStartOver, startEvidence } from './helpers/cli-start-run.mjs';
import { START_AGE_REPORT } from './helpers/credential-age-report.mjs';

// Loaded after the harness has installed its test hooks, so the client's purchase hold and the seller's test stand-ins apply.
const { SELLER_CONFIG_FILE, SELLER_SESSION_KEY_FILE } = await import('../src/cli/config.mjs');
const { runSessionKey } = await import('../src/cli/session-key.mjs');
const { sellerDelegatedKeyProbe } = await import('../src/dacs/seller-delegated-keys.mjs');
const { listingPin } = await import('../src/dacs/purchase-protocol.mjs');
const { acquireSellerStateLock, SELLER_STATE_LOCK_FILE } = await import('../src/devnet-demo/seller-state-lock.mjs');
const { purchaseWorld } = await import('./helpers/cli-start-purchase-world.mjs');
const { writeConfig } = await import('./helpers/listing-publish-world.mjs');
const { testWallet } = await import('./helpers/protocol-fixture.mjs');
const { main } = await import('../src/cli/main.mjs');
const { START_DRAIN_DEADLINE_MS } = await import('../src/cli/start.mjs');
const { recordedReads } = await import('../../dacs-client/test/helpers/tp1-node-fixture.mjs');
const SESSION_KEY_FORMAT = 'dacs-seller-session-key/v1';
const SESSION_KEY_PATTERN = /^did:demos:agent:[0-9a-f]{64}$/;
const JOB_ID = '01J8N4YV7YVYQ4DB7M8T000001';
// The last base64url character of a 32-byte key takes only its top four bits; the next character in its group sets the two pad
// bits and keeps the same 32 bytes, so the text is not the canonical encoding.
const NONCANONICAL_LAST = new Map([['A', 'B'], ['Q', 'R'], ['g', 'h'], ['w', 'x']]);
const nonCanonical = (text) => text.slice(0, -1) + (NONCANONICAL_LAST.get(text.at(-1)) ?? 'B');

const keyPathOf = (dataDirectory) => join(dataDirectory, SELLER_SESSION_KEY_FILE);
const sessionKeyRecord = (encryptionKey) => Buffer.from(`${JSON.stringify({ format: SESSION_KEY_FORMAT, encryptionKey })}\n`);
const validKeyText = () => Buffer.alloc(32, 1).toString('base64url');

/** Every entry under `directory` with its mode, owner and, for a regular file, its bytes. */
function snapshot(directory) {
  return readdirSync(directory).sort().map((name) => {
    const stat = lstatSync(join(directory, name));
    return [name, stat.mode, stat.uid, stat.isFile() ? readFileSync(join(directory, name)).toString('base64') : null];
  });
}

/** The purchase world with delegated sessions turned on: its key file published, then seller.json naming it. */
async function delegatedWorld(t) {
  const world = await purchaseWorld(t);
  await runSessionKey({ dataDirectory: world.dataDirectory, stdout: { write() {} } });
  writeConfig(world.dataDirectory, { ...world.config, delegatedSessions: { encryptionKeyPath: keyPathOf(world.dataDirectory) } });
  return world;
}

/** The scope one job's session key is begun under, on the started host's own Listing pin. */
const scopeFor = (world) => ({ jobId: JOB_ID, buyer: testWallet(13).claim, listingPin: listingPin(world.listing), expiresAt: Date.now() + 60_000 });

/** Runs `dacs-seller start --data-dir <dir>` through the command table; resolves `{ status, stdout, stderr }`. */
async function dispatchStart(world) {
  const stdout = callbackSink(), stderr = callbackSink();
  const status = await main(['start', '--data-dir', world.dataDirectory], { stdout, stderr, identity: fixtureIdentity });
  return { status, stdout: stdout.text, stderr: stderr.text };
}

/** A POST of `body` to `path` on `host`, with the public origin's Host header; resolves `{ status, body }`. */
function postRoute(host, path, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const sent = httpRequest(new URL(path, host.url), { method: 'POST', headers: { host: new URL(host.publicOrigin).host,
      'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } }, (reply) => {
      let text = '';
      reply.setEncoding('utf8').on('data', (chunk) => { text += chunk; }).on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(text); } catch { /* a refusal body that is not JSON stays null */ }
        resolve({ status: reply.statusCode, body: parsed });
      });
    });
    sent.on('error', reject);
    sent.end(payload);
  });
}

test('start with delegatedSessions in seller.json gives the host the key from the session key file, and the host serves delegated sessions', async (t) => {
  const world = await delegatedWorld(t), run = await runStartOver(t, world);
  assert.ok(run.host, 'start listens');
  const options = hostStarts.at(-1).args[0];
  assert.equal(options.dataDirectory, world.dataDirectory);
  assert.equal(typeof options.buildCapabilities, 'function');
  assert.equal(typeof options.beforeListen, 'function');
  assert.ok(options.signal instanceof AbortSignal);
  assert.equal(options.signal.aborted, false);
  assert.equal(options.abortDeadlineMs, START_DRAIN_DEADLINE_MS);
  assert.ok(options.delegatedSessions?.encryptionKey instanceof Uint8Array, 'the host got the key read from the file');
  assert.match(run.host.sessions.begin(scopeFor(world)).claim, SESSION_KEY_PATTERN);
  assert.notEqual((await postRoute(run.host, DACS_SELLER_SESSION_PATHS.begin, {})).status, 404, 'the begin route is served');
  const direct = await postRoute(run.host, DACS_SELLER_HTTP_PATHS.payments, {});
  assert.deepEqual([direct.status, direct.body?.error], [403, 'seller_session_identity_required']);
  assert.equal(run.stdout.text, `listening: ${run.host.url}\npublic origin: ${world.config.publicOrigin}\n${START_AGE_REPORT}`);
  await run.stop();
});

test('start without delegatedSessions passes no session key to the host, which serves no session route, as before', async (t) => {
  const world = await purchaseWorld(t), run = await runStartOver(t, world);
  assert.ok(run.host, 'start listens');
  assert.equal(Object.hasOwn(hostStarts.at(-1).args[0], 'delegatedSessions'), false);
  assert.equal(run.host.sessions, undefined);
  assert.equal((await postRoute(run.host, DACS_SELLER_SESSION_PATHS.begin, {})).status, 404);
  await run.stop();
});

test('start refuses a missing session key file with seller_session_key_missing before the lock, and writes nothing', async (t) => {
  const world = await delegatedWorld(t);
  rmSync(keyPathOf(world.dataDirectory));
  const before = snapshot(world.dataDirectory), starts = hostStarts.length, loads = startEvidence.loads.length;
  assert.deepEqual(await dispatchStart(world), { status: 1, stdout: '', stderr: '{"code":"seller_session_key_missing"}\n' });
  assert.equal(hostStarts.length, starts, 'startSellerHost was never called');
  assert.equal(startEvidence.loads.length, loads, 'the packaged evidence was never read');
  assert.deepEqual(snapshot(world.dataDirectory), before);
  assert.equal(existsSync(join(world.dataDirectory, SELLER_STATE_LOCK_FILE)), false, 'there is no lock file');
});

test('start refuses a malformed session key file with seller_session_key_format_invalid and writes nothing', async (t) => {
  const world = await delegatedWorld(t), keyPath = keyPathOf(world.dataDirectory), canonical = validKeyText();
  const cases = {
    'not UTF-8': Buffer.from([0xff, 0xfe]),
    'not JSON': Buffer.from('{'),
    'an extra member': Buffer.from(`${JSON.stringify({ format: SESSION_KEY_FORMAT, encryptionKey: canonical, extra: true })}\n`),
    'a missing member': Buffer.from(`${JSON.stringify({ format: SESSION_KEY_FORMAT })}\n`),
    'another format string': Buffer.from(`${JSON.stringify({ format: 'dacs-seller-session-key/v2', encryptionKey: canonical })}\n`),
    'a non-string key': Buffer.from(`${JSON.stringify({ format: SESSION_KEY_FORMAT, encryptionKey: 42 })}\n`),
    'a padded key': Buffer.from(`${JSON.stringify({ format: SESSION_KEY_FORMAT, encryptionKey: `${canonical}=` })}\n`),
    'a non-canonical key': Buffer.from(`${JSON.stringify({ format: SESSION_KEY_FORMAT, encryptionKey: nonCanonical(canonical) })}\n`),
    'a 31-byte key': sessionKeyRecord(Buffer.alloc(31, 1).toString('base64url')),
    'a 33-byte key': sessionKeyRecord(Buffer.alloc(33, 1).toString('base64url')),
  };
  for (const [label, bytes] of Object.entries(cases)) {
    writeFileSync(keyPath, bytes, { mode: 0o600 });
    assert.deepEqual(await dispatchStart(world), { status: 1, stdout: '', stderr: '{"code":"seller_session_key_format_invalid"}\n' }, label);
    assert.deepEqual(readFileSync(keyPath), bytes, `${label}: the stored file is unchanged`);
  }
});

test('start refuses a session key file that is not a private regular file of this user, or outside a private data directory, and writes nothing', async (t) => {
  const world = await delegatedWorld(t), dataDirectory = world.dataDirectory, keyPath = keyPathOf(dataDirectory);
  const target = join(dataDirectory, 'session-key-link-target.json');
  const cases = [
    ['mode 0644', () => { writeFileSync(keyPath, sessionKeyRecord(validKeyText())); chmodSync(keyPath, 0o644); }, 'seller_session_key_unavailable'],
    ['a symbolic link', () => { writeFileSync(target, sessionKeyRecord(validKeyText()), { mode: 0o600 }); rmSync(keyPath, { recursive: true, force: true }); symlinkSync(target, keyPath); }, 'seller_session_key_unavailable'],
    ['a directory', () => { rmSync(keyPath, { recursive: true, force: true }); mkdirSync(keyPath, { mode: 0o700 }); }, 'seller_session_key_unavailable'],
    ['an empty file', () => { rmSync(keyPath, { recursive: true, force: true }); writeFileSync(keyPath, Buffer.alloc(0), { mode: 0o600 }); }, 'seller_session_key_unavailable'],
    ['a 257-byte file', () => { rmSync(keyPath, { recursive: true, force: true }); writeFileSync(keyPath, Buffer.alloc(257, 0x20), { mode: 0o600 }); }, 'seller_session_key_unavailable'],
  ];
  for (const [label, arrange, code] of cases) {
    arrange();
    const before = snapshot(dataDirectory);
    assert.deepEqual(await dispatchStart(world), { status: 1, stdout: '', stderr: `{"code":"${code}"}\n` }, label);
    assert.deepEqual(snapshot(dataDirectory), before, `${label}: nothing is written`);
  }
  writeFileSync(keyPath, sessionKeyRecord(validKeyText()), { mode: 0o600 });
  chmodSync(dataDirectory, 0o755);
  try {
    const before = snapshot(dataDirectory);
    assert.deepEqual(await dispatchStart(world), { status: 1, stdout: '', stderr: '{"code":"seller_session_key_location_invalid"}\n' });
    assert.deepEqual(snapshot(dataDirectory), before, 'nothing is written');
  } finally {
    chmodSync(dataDirectory, 0o700);
  }
});

test('no start output or refusal carries the session key in any encoding', async (t) => {
  const world = await delegatedWorld(t), key = Buffer.from(JSON.parse(readFileSync(keyPathOf(world.dataDirectory), 'utf8')).encryptionKey, 'base64url');
  const forms = [key.toString('hex'), key.toString('base64'), key.toString('base64url')];
  const run = await runStartOver(t, world);
  for (const form of forms) assert.ok(!run.stdout.text.includes(form), 'stdout carries no encoding of the key');
  await run.stop();
  rmSync(keyPathOf(world.dataDirectory));
  const refused = await dispatchStart(world);
  for (const form of forms) assert.ok(!refused.stderr.includes(form), 'a refusal carries no encoding of the key');
  const configBytes = readFileSync(join(world.dataDirectory, SELLER_CONFIG_FILE), 'utf8');
  for (const form of forms) assert.ok(!configBytes.includes(form), 'seller.json carries no encoding of the key');
});

test('a restart with the same session key file reopens the stored session key, and a replaced key file leaves it unopened and unreplaced', async (t) => {
  const world = await delegatedWorld(t), scope = scopeFor(world), keyPath = keyPathOf(world.dataDirectory);
  const first = await runStartOver(t, world), claim = first.host.sessions.begin(scope).claim, revision = first.host.sessions.state(scope.jobId).revision;
  await first.stop();
  const second = await runStartOver(t, world);
  assert.equal(second.host.sessions.begin(scope).claim, claim, 'the restart replays the same claim');
  await second.stop();
  const replaced = sessionKeyRecord(Buffer.alloc(32, 0x42).toString('base64url'));
  writeFileSync(keyPath, replaced, { mode: 0o600 });
  const third = await runStartOver(t, world);
  assert.throws(() => third.host.sessions.begin(scope), (error) => error?.code === 'seller_session_row_invalid' && error.cause === undefined);
  const state = third.host.sessions.state(scope.jobId);
  assert.deepEqual([state.claim, state.revision], [claim, revision], 'the stored row is unchanged');
  await third.stop();
  assert.deepEqual(readFileSync(keyPath), replaced, 'the replaced key file is never replaced');
});

test('the start process zero-fills its own copy of the session key once the host has started or failed to start', async (t) => {
  const world = await delegatedWorld(t);
  const run = await runStartOver(t, world), options = hostStarts.at(-1).args[0];
  assert.ok(options.delegatedSessions.encryptionKey.every((byte) => byte === 0), 'the caller copy is zero after start');
  assert.match(run.host.sessions.begin(scopeFor(world)).claim, SESSION_KEY_PATTERN, 'the host keeps its own copy');
  await run.stop();

  const lock = await acquireSellerStateLock(world.dataDirectory);
  t.after(() => lock.release());
  assert.deepEqual(await dispatchStart(world), { status: 1, stdout: '', stderr: '{"code":"seller_state_locked"}\n' });
  const refused = hostStarts.at(-1).args[0];
  assert.ok(refused.delegatedSessions.encryptionKey.every((byte) => byte === 0), 'the caller copy is zero after a refused start');
  assert.equal(sellerDelegatedKeyProbe(refused.delegatedSessions).keyCopyZeroed(), true, 'the host zero-filled its own copy');
});

/** Block `number` of `node` at `timestamp` (seconds) with these transaction hashes, in every column of a recorded node block. */
function nodeBlock(node, number, timestamp, transactions) {
  const { response } = JSON.parse(recordedReads.reads.find(read => read.message === 'getBlockByNumber').rawAnswer);
  return { ...response, number, hash: node.blockHash(number), content: { ...response.content, timestamp, previousHash: node.blockHash(number - 1), ordered_transactions: transactions } };
}

// A buyer whose Agreement writes are also the account history read by the seller.
// Each Agreement has its own block before the seller's commitment block.
async function unpaidBuyer(world, started) {
  const { canonicalize, contentHash, createFixedPriceAgreementSignatureContribution, createFixedPriceAgreementSigningPlan,
    deriveFixedPriceAgreement, finalizeFixedPriceAgreementContributions, fixedPriceAgreementLogicalAddress, logicalToStorageProgramName, sha256Hex } = await import('@kynesyslabs/dacs');
  const { signedCreateContent, signedTransaction, nodeTransactionAnswer, nodeStorageAnswer, nodeSearchRow } = await import('../../../test/helpers/node-transaction-answer.mjs');
  const { buildStorageProgramCreatePayload, deriveStorageAddress } = await import('../src/dacs/wallet-transactions.mjs');
  const { contributionVerifier } = await import('../src/dacs/purchase-protocol.mjs');
  const { hostBuyer } = await import('./helpers/host-context-client.mjs');
  const { wireBuyer } = await import('./helpers/wire-buyer.mjs');
  const { jsonResponse, ok } = await import('./helpers/seller-node-wallet-world.mjs');
  const { host, binding } = started, { signer, listing, node } = world, buyer = testWallet(13), history = [];
  const http = await hostBuyer(host, listing, { buyer, seller: signer, clock: Date.now });
  const wire = await wireBuyer({ buyer: { claim: buyer.claim, sign: buyer.signBytes }, seller: { claim: signer.claim, sign: signer.signBytes },
    listingPin: host.listingPin, publicEndpoint: listing.seller.publicEndpoint, clock: Date.now, readCommitmentReceipt: started.walletSession.readCommitmentReceipt });
  const previous = node.reply;
  node.reply = row => {
    const { message, data } = row.body?.params?.[0] ?? {};
    if (data?.address === buyer.address) {
      if (message === 'getAddressNonce') return jsonResponse(ok(history.length));
      if (message === 'getTransactionHistory') return jsonResponse(ok([...history].reverse().slice(data.start, data.start + data.limit)));
    }
    return previous?.(row);
  };
  // The world answers for a served record without the envelope of a node's reply.
  const { fetch } = node;
  node.fetch = async (url, init) => {
    const answer = await fetch(url, init);
    if (new URL(url).pathname !== '/') return answer;
    const reply = await answer.clone().json();
    return Object.hasOwn(reply, 'extra') ? answer : jsonResponse({ ...reply, require_reply: false, extra: null });
  };
  return async jobId => {
    const context = await http.requestContext(jobId);
    assert.equal(context.status, 200, context.text);
    const { input } = context.body.value;
    const plan = createFixedPriceAgreementSigningPlan(deriveFixedPriceAgreement(input));
    const { agreementHash, planHash } = plan;
    const send = async (path, body) => http.post(path, await wire.signRequest(path, body, { jobId, agreementHash }));
    const buyerContribution = await createFixedPriceAgreementSignatureContribution(plan, 'buyer', { party: buyer.claim, algorithm: 'ed25519', sign: buyer.signBytes });
    const material = { proposalVersion: '1', plan, buyerContribution }, proposalHash = sha256Hex(canonicalize(material));
    const proposed = await send(DACS_SELLER_HTTP_PATHS.proposals, { proposal: { ...material, proposalHash }, buyerIdentityBundle: input.buyer.identityBundle,
      transportIdentity: { jobId, planHash, agreementHash, buyer: buyer.claim, seller: signer.claim, proposalHash } });
    assert.equal(proposed.body.disposition, 'complete', proposed.text);
    const agreement = await finalizeFixedPriceAgreementContributions(plan, [buyerContribution, proposed.body.contribution], contributionVerifier);
    const logicalAddress = fixedPriceAgreementLogicalAddress(jobId), programName = logicalToStorageProgramName(logicalAddress);
    const nonce = history.length + 1, storageAddress = deriveStorageAddress(buyer.address, programName, nonce, '');
    const { content } = buildStorageProgramCreatePayload({ from: buyer.address, storageAddress, programName, logicalAddress,
      signedListing: agreement, nonce, timestamp: Date.now() });
    Object.assign(content.data[1].metadata, { artifactKind: 'Agreement', contentHash: contentHash(agreement),
      envelopeHash: sha256Hex(canonicalize(agreement)), networkBinding: structuredClone(binding) });
    const blockNumber = nonce + 1;
    const signedProjection = signedTransaction(signedCreateContent({ ...content, network: binding.network, chainIdentity: binding.chainIdentity },
      { referenceBlock: blockNumber - 1, addressLast: true }), text => '0x' + buyer.signBytes(Buffer.from(text)).toString('hex'));
    const tx = nodeTransactionAnswer(signedProjection, { blockNumber }), native = nodeStorageAnswer(signedProjection);
    history.push(tx);
    node.serveRecord({ tx, native, state: { rows: [nodeSearchRow(native)] },
      block: nodeBlock(node, blockNumber, Math.floor(Date.now() / 1000), [tx.hash]) });
    const answer = await send(DACS_SELLER_HTTP_PATHS.commitments, { jobId, signedProjection });
    assert.equal(answer.body.status, 'committed', answer.text);
    return agreement.terms.deadline;
  };
}

// Reserve the other open orders in one transaction. Their shares stay constant across the restart.
function reserveOtherOrders(db, count, listingPin, seller) {
  const routes = ['context', 'proposals', 'commitments', 'payments'].map(name => DACS_SELLER_HTTP_PATHS[name]);
  const slots = Object.fromEntries(routes.map(route => [route, 'open']));
  const insert = db.prepare("INSERT INTO kit_allocations (jobId, allocationId, state, rev, record) VALUES (?, ?, 'live', 1, ?)");
  db.transaction(() => {
    for (let index = 0; index < count; index++) {
      const jobId = JOB_ID.slice(0, -6) + String(500000 + index), allocationId = 'TEST-open-' + index;
      insert.run(jobId, allocationId, JSON.stringify({ jobId, allocationId, slots, listingPin, seller, buyer: 'TEST-open' }));
    }
  })();
}

test('start with default limits returns committed orders to capacity on complete unpaid proofs across restart and serves the next buyer', async t => {
  const { default: Database } = await import('better-sqlite3');
  const { sessionBuilds } = await import('./helpers/cli-start-factory-stand-ins.mjs');
  const { T0, blockAfterPayments, jsonResponse, ok } = await import('./helpers/seller-node-wallet-world.mjs');
  const { DEFAULT_NONCE_WINDOW_MS, retainedReservationRead } = await import('../src/dacs/seller-transport-auth.mjs');
  const hour = 3_600_000, mark = 20;
  // Only a build with a last block for a signed write lets the seller close an unpaid order. The seller published its Listing over the
  // same node connection, so the Listing's CREATE records the started session's exact binding.
  const deployment = windowDeployment(t), build = { version: '1.0.0-rc.35', room10: true };
  const publisher = await purchaseWorld(t, { deployment });
  Object.assign(publisher.node, build);
  const published = await publisher.start(), listingBinding = structuredClone(published.binding);
  await published.close();
  startEvidence.deployment = deployment;
  t.after(() => { startEvidence.deployment = null; });
  let sweep;
  const every = globalThis.setInterval;
  t.mock.method(globalThis, 'setInterval', (callback, ms, ...args) => {
    if (ms === 60_000) sweep = callback;
    return every(callback, ms, ...args);
  });
  const world = await purchaseWorld(t, { deployment, listingBinding }), { node } = world;
  writeConfig(world.dataDirectory, world.config);
  const listing = new Set(node.applied.keys());
  node.blockOf = tx => listing.has(tx.hash) ? 1 : 8;
  Object.assign(node, build, { head: 8 });
  node.reply = row => {
    const call = row.body?.params?.[0], number = call?.data?.blockNumber;
    if (call?.message !== 'getBlockByNumber' || !(number >= 3)) return undefined;
    const included = [...node.applied.values()].filter(tx => node.blockOf(tx) === number);
    return jsonResponse(ok(nodeBlock(node, number, (number >= mark ? T0 + hour : T0) / 1000, included.map(tx => tx.hash))));
  };
  const run = await runStartOver(t, world);
  assert.ok(run.started);
  const capabilities = startEvidence.builds.at(-1).result;
  assert.deepEqual([capabilities.contextSessionState, capabilities.maxJobs, capabilities.maxRecords, capabilities.maxReservationUnits],
    [undefined, 10_000, 10_000, undefined]);
  const session = () => sessionBuilds.at(-1).args[0].session;
  const room = () => session().journalRoom.report();
  const ready = async host => JSON.parse((await routeAnswer(host, '/ready')).body);
  const db = new Database(join(world.dataDirectory, 'transport', 'transport.sqlite'));
  t.after(() => db.close());
  const count = (sql, ...args) => db.prepare('SELECT count(*) FROM ' + sql).pluck().get(...args);
  const used = () => {
    const { where, cutoff } = retainedReservationRead({ nonceWindowMs: DEFAULT_NONCE_WINDOW_MS, nowMs: Date.now() });
    return count('kit_reservations WHERE ' + where, cutoff);
  };
  const full = room();
  assert.equal(full.stores[0].rowsLimit, 4096);
  assert.equal(full.stores[0].bytesLimit, 32 * 1024 * 1024);
  assert.ok(full.ordersFit > 2);
  const others = full.ordersFit - 2;
  reserveOtherOrders(db, others, run.host.listingPin, world.signer.claim);
  const baseline = room().stores[0];
  const taken = () => {
    const { rowsUsed, rowsSetAside } = room().stores[0];
    const places = count('kit_job_holds h WHERE NOT EXISTS (SELECT 1 FROM kit_slot_retirements r WHERE r.job = h.jobId AND r.job_retired = 1)');
    return { places, live: count("kit_allocations WHERE state = 'live'") - others, kept: rowsSetAside - baseline.rowsSetAside,
      written: rowsUsed - baseline.rowsUsed, charged: used(), stored: count('kit_reservations') };
  };
  assert.deepEqual(taken(), { places: 0, live: 0, kept: 0, written: 0, charged: 0, stored: 0 });
  const commit = await unpaidBuyer(world, run.started), jobs = [];
  while (room().ordersFit > 0) {
    assert.ok(jobs.length < 5, 'the remaining journal space fills within the hourly buyer allowance');
    const jobId = JOB_ID.slice(0, -6) + String(100000 + jobs.length);
    assert.equal(await commit(jobId), T0 + hour);
    jobs.push(jobId);
  }
  const n = jobs.length;
  assert.ok(n > 1);
  const held = { places: n, live: n, kept: 18 * n, written: 18 * n, charged: 3 * n, stored: 3 * n };
  assert.deepEqual(taken(), held);
  assert.deepEqual((await ready(run.host)).causes, ['kit_capacity_drain']);
  await assert.rejects(run.started.buyer.admit(), /503.*seller_not_ready/);
  const writes = () => [world.signatures.length, node.broadcasts.length];
  const before = writes();
  world.wall.offsetMs = hour;
  node.head = mark;
  await sweep();
  const proofs = async () => (await session().artifactJournal.entries()).filter(([, row]) =>
    row.input?.artifactKind === 'FinalityCommitmentRecord' && jobs.includes(row.input.artifact.jobId)).map(([, row]) => row.unpaidClose);
  assert.deepEqual((await proofs()).map(proof => [proof.closingBlock.number, proof.digest]), jobs.map(() => [mark, undefined]));
  assert.deepEqual(taken(), held);
  assert.deepEqual(await run.stop(), { error: null });
  const next = await runStartOver(t, world);
  assert.ok(next.started);
  assert.deepEqual(taken(), held);
  assert.equal(room().ordersFit, 0);
  node.head = mark + 16;
  await sweep();
  assert.deepEqual((await proofs()).map(proof => Boolean(proof.digest)), jobs.map(() => true));
  // The two Vet writes and the commitment now keep a signature and an observed outcome each.
  // That already makes room, so the capacity check leaves retirement to the next regular sweep.
  const shortened = { ...held, written: 6 * n };
  assert.deepEqual(taken(), shortened);
  assert.ok(room().ordersFit > 0);
  assert.deepEqual(writes(), before);
  const journalSnapshot = async () => {
    const rows = session().artifactJournal.usage(() => null).rows;
    const active = rows.filter(row => !row.archived).length;
    const filed = rows.filter(row => row.archived).length;
    const entries = (await session().artifactJournal.entries()).sort(([a], [b]) => a.localeCompare(b));
    return { active, filed, total: rows.length, entries };
  };
  const beforeFiling = await journalSnapshot();
  await sweep();
  // An ordinary order that ended unpaid keeps its rows in the active budget, as in Phase 0: none is filed, and every entry stays readable.
  assert.deepEqual(taken(), { ...shortened, places: 0, live: 0, kept: 0, charged: 0, stored: 0 });
  assert.deepEqual(await journalSnapshot(), beforeFiling);
  assert.equal(count('kit_slot_retirements WHERE job_retired = 1 AND context_retired = 1'), n);
  assert.deepEqual(writes(), before);
  assert.ok(room().ordersFit > 0);
  assert.equal((await ready(next.host)).ready, true);
  const previous = new Set(node.applied.keys()), blockOf = node.blockOf;
  node.blockOf = tx => previous.has(tx.hash) ? blockOf(tx) : Math.max(40, blockAfterPayments(tx));
  node.head = 40;
  const { jobId } = await next.started.buyer.agree();
  assert.equal((await next.started.buyer.commit(jobId)).body.status, 'committed');
  node.head = 1000;
  const answer = await next.started.buyer.pay(jobId);
  assert.equal(answer.body.delivery?.status, 'delivery-ready', JSON.stringify(answer.body));
  assert.equal(taken().kept, 0);
  assert.equal(taken().places, 1);
  world.wall.offsetMs += hour;
  await sweep();
  assert.equal(taken().places, 0);
  assert.equal(used(), 0);
  assert.deepEqual(await next.stop(), { error: null });
});
