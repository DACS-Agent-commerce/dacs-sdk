// Unshipped test helper for the testnet buy driver's seller process: a retained-Listing fixture world verified member by member,
// an HTTPS relay of that same fixture node, and a disposable copy of the prepared installed consumer whose four evidence pins
// and record files are signed for the relay. The purchase fixture is re-signed for a current validity window; the child
// runs the shipped package on its own clock without a test preload.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, existsSync, fstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { createLoopbackTestCa } from '../../packages/dacs-client/test/helpers/loopback-test-ca.mjs';
import { readListingPublication, validateListingStageRecord } from '../../packages/dacs-seller/src/cli/listing-publication-record.mjs';
import { adoptedStageFields, writeConfig } from '../../packages/dacs-seller/test/helpers/listing-publish-world.mjs';
import { attachIdentityPresentation, attachListingSignature, buildUnsignedIdentityBundle, listingSigningMessage } from '../../packages/dacs-seller/src/dacs/listing.mjs';
import { railSteward } from '../../packages/dacs-seller/test/helpers/rail-authority-fixture.mjs';
import { signedDeploymentRecord, testDeployerKey } from '../../packages/dacs-seller/test/helpers/qualification-inputs.mjs';
import { shippedBuildEvidence } from '../../packages/dacs-seller/test/helpers/shipped-build-evidence.mjs';
import { windowBuild } from '../../packages/dacs-seller/test/helpers/order-deployment.mjs';
import { staleSetupReason } from '../../scripts/prepare-seller-consumer.mjs';

const { PINNED_RAIL_SHA256, PINNED_STEWARD_PUBLIC_KEY } = await import('../../packages/dacs-seller/src/cli/seller-composition.mjs');
const { PINNED_DEPLOYMENT_SHA256, PINNED_DEPLOYER_PUBLIC_KEY } = await import('../../packages/dacs-seller/src/devnet-demo/deployment-qualification.mjs');

/** The packaged seller bin in the checkout, the executable startSellerProcess names. */
export const PRODUCTION_BIN = fileURLToPath(new URL('../../packages/dacs-seller/bin/dacs-seller.mjs', import.meta.url));

const SELLER_PACKAGE = join('node_modules', '@kynesyslabs', 'dacs-seller');
const RECORDS = join('vectors', 'testnet-records');
const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const STORAGE_PROGRAM_PATH = /^\/storage-program\/stor-[0-9a-f]{40}$/;
const DISPOSE_KILL_WAIT_MS = 10_000;

// Replaces the one occurrence of `from` in the file at `path` with `to`.
function replaceOnce(path, from, to) {
  const text = readFileSync(path, 'utf8');
  if (text.split(from).length !== 2) throw new Error(`TEST ${path} does not hold ${from} once`);
  writeFileSync(path, text.replace(from, to));
}

// The parent environment's NODE_OPTIONS without any `--import` entry, so the child loads no test loader.
function stripImports(nodeOptions = '') {
  const tokens = nodeOptions.split(/\s+/).filter(Boolean), kept = [];
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index] === '--import') { index += 1; continue; }
    if (!tokens[index].startsWith('--import=')) kept.push(tokens[index]);
  }
  return kept.join(' ');
}

// A free loopback port for the child's own listener. It is below the ports a system gives out by itself (from 32768 on Linux and 49152 on
// macOS), so no other server or connection is given it before the child listens.
async function freePort() {
  for (let port = 20_000 + Math.floor(Math.random() * 10_000); port < 32_768; port += 1) {
    const server = createTcpServer();
    const free = await new Promise((resolve) => { server.once('error', () => resolve(false)).listen(port, '127.0.0.1', () => server.close(() => resolve(true))); });
    if (free) return port;
  }
  throw new Error('TEST no free loopback port below 32768');
}

/**
 * Checks that `world` holds the retained-Listing handoff the installed seller child needs: the same `replayNode` instance (when `expectedNode` is
 * given) with callable `fetch` and an `applied` Map, a validated stage-5 publication with its exact reference, the matching
 * applied storage CREATE and the node's fresh receipt. Resolves stage 5; throws on any member that differs or is missing.
 */
export async function assertSellerChainHandoff(world, expectedNode) {
  const node = world?.node;
  if (expectedNode !== undefined && node !== expectedNode) throw new Error('TEST the world does not hand back the retained fixture node instance');
  if (typeof node?.fetch !== 'function') throw new Error('TEST the retained fixture node has no fetch');
  if (!(node.applied instanceof Map)) throw new Error('TEST the retained fixture node has no applied transactions');
  const stages = await readListingPublication(world.dataDirectory, world.config?.listing?.listingId);
  const stage5 = stages.at(-1);
  if (stage5?.stage !== 5) throw new Error('TEST the retained Listing has no validated stage 5');
  const reference = stage5.reference;
  const tx = node.applied.get(reference.transactionRef.value);
  if (tx === undefined) throw new Error('TEST the retained CREATE is not applied on the fixture node');
  if (tx.content?.to !== reference.nativeAddress || tx.content?.data?.[0] !== 'storageProgram') {
    throw new Error('TEST the applied CREATE does not hold the retained Listing storage program');
  }
  const origin = world.config?.rpcUrl ?? world.endpoint;
  const programResponse = await node.fetch(new URL(`/storage-program/${reference.nativeAddress}`, origin).href, { method: 'GET' });
  if (!programResponse?.ok) throw new Error('TEST the fixture node answered no storage program for the retained Listing');
  const program = await programResponse.json();
  if (canonicalize(program?.data) !== canonicalize(stage5.listing)) throw new Error('TEST the fixture node returned other Listing bytes');
  if (program.storageAddress !== reference.nativeAddress || program.owner !== tx.content.from) throw new Error('TEST the fixture node returned another storage program');
  const receiptResponse = await node.fetch(origin, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'nodeCall', params: [{ message: 'getTxByHash', data: { hash: reference.transactionRef.value } }] }) });
  const receipt = await receiptResponse.json();
  if (receipt?.result !== 200 || receipt.response?.hash !== reference.transactionRef.value || receipt.response?.status !== 'confirmed') {
    throw new Error('TEST the fixture node returned no fresh receipt for the retained CREATE');
  }
  return stage5;
}

/**
 * Relays `world.node` (the retained fixture node, never a second one) over loopback HTTPS. `requests` records every forwarded
 * read's `{ method, path, body, status, response }`, the response bounded. Only POST `/` JSON-RPC bodies of at most 1 MiB and
 * bodyless GET `/storage-program/stor-<40 hex>` are forwarded; anything else answers 404. Resolves `{ endpoint, requests, close }`.
 * `options` may supply the leaf `{ key, cert }`; without it the relay makes its own test CA. `close()` stops the server.
 */
export async function createSellerFixtureNode(world, { key, cert } = {}) {
  await assertSellerChainHandoff(world);
  let ownRoot;
  if (key === undefined || cert === undefined) {
    ownRoot = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-seller-relay-')));
    const leaf = createLoopbackTestCa(ownRoot).issue(Date.now() + 3_600_000, { san: 'IP:127.0.0.1' });
    ({ key, cert } = leaf);
  }
  const requests = [];
  const server = createServer({ key, cert }, async (request, response) => {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > MAX_REQUEST_BYTES) break;
      chunks.push(chunk);
    }
    if (size > MAX_REQUEST_BYTES) { response.writeHead(413).end(); return; }
    const body = Buffer.concat(chunks), path = new URL(request.url, 'https://relay.invalid').pathname;
    const rpc = request.method === 'POST' && path === '/';
    const program = request.method === 'GET' && STORAGE_PROGRAM_PATH.test(path) && size === 0;
    if (!rpc && !program) { response.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"TEST-relay-path"}'); return; }
    try {
      const answer = await world.node.fetch(new URL(path, world.config?.rpcUrl ?? world.endpoint).href, { method: request.method,
        headers: { ...request.headers }, body: rpc ? body.toString('utf8') : undefined });
      const declared = Number(answer.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) { response.writeHead(502).end(); return; }
      const bytes = Buffer.from(await answer.arrayBuffer());
      if (bytes.length > MAX_RESPONSE_BYTES) { response.writeHead(502).end(); return; }
      requests.push({ method: request.method, path, body: rpc ? body : null, status: answer.status, response: bytes });
      response.writeHead(answer.status, { 'content-type': answer.headers.get('content-type') ?? 'application/json' });
      response.end(bytes);
    } catch { response.writeHead(502).end(); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `https://127.0.0.1:${server.address().port}/`;
  const close = () => {
    server.closeAllConnections?.();
    server.close();
    if (ownRoot !== undefined) rmSync(ownRoot, { recursive: true, force: true });
  };
  return { endpoint, requests, close };
}

// Re-signs the purchase fixture's historical Listing, presentation and CREATE together for a current child clock.
// This changes only the fresh fixture, before any child or relay uses it; the same node retains its new signed reference.
async function refreshFixtureWindow(world, stage5, now) {
  const { signer, node } = world;
  const unsigned = buildUnsignedIdentityBundle({ address: signer.address, presentedAt: now - 1000,
    sessionNonce: stage5.listing.seller.identity.sessionNonce });
  const identity = attachIdentityPresentation(unsigned, signer.signBytes(Buffer.from(unsigned.message)).toString('base64url'));
  const draft = structuredClone(stage5.listing);
  delete draft.signature;
  draft.seller.identity = identity;
  draft.validity = { notBefore: now - 60_000, notAfter: now + 7 * 24 * 3600_000 };
  const listing = attachListingSignature(draft, signer.signBytes(Buffer.from(listingSigningMessage(draft))).toString('base64url'));
  const tx = structuredClone(node.applied.get(stage5.reference.transactionRef.value));
  const create = tx.content.data[1];
  create.data = listing;
  create.metadata.contentHash = contentHash(listing);
  create.metadata.envelopeHash = sha256Hex(canonicalize(listing));
  tx.content.timestamp = now;
  tx.hash = sha256Hex(JSON.stringify(tx.content));
  tx.signature = { type: 'ed25519', data: `0x${signer.signBytes(Buffer.from(tx.hash)).toString('hex')}` };
  node.applied.delete(stage5.reference.transactionRef.value);
  node.applied.set(tx.hash, tx);
  const published = validateListingStageRecord({ ...stage5, ...await adoptedStageFields(node, listing) });
  writeFileSync(join(world.dataDirectory, 'listing', listing.listingId, '5-published.json'), `${JSON.stringify(published)}\n`);
  world.listing = listing;
  world.stage5 = published;
}

/**
 * Prepares the installed seller child over `world`: verifies the retained-Listing handoff, copies the prepared consumer from
 * `DACS_SELLER_SMOKE_DIR` to a disposable directory, signs fixture deployment and rail records for the relay and rewrites the
 * copy's four pins, points seller.json at the relay with a free listener port, and strips every `--import` from the child's
 * NODE_OPTIONS. The purchase fixture and deployment evidence are signed for the current time. Resolves `{ productionBin, preparedBin, childEnv, spawnImpl, fixtureNode, dispose }`; `spawnImpl` asserts the
 * production executable, argv and stdio, then runs `preparedBin` with `childEnv`. `dispose` closes the relay and removes the copy
 * only after the child exits. Throws, never skips, without a fresh prepared consumer.
 */
export async function prepareSellerChild(t, world) {
  const consumer = process.env.DACS_SELLER_SMOKE_DIR;
  if (consumer === undefined || consumer === '') throw new Error('TEST prepareSellerChild needs DACS_SELLER_SMOKE_DIR made by npm run seller:prepare');
  const stale = staleSetupReason(consumer);
  if (stale !== null) throw new Error(`TEST the prepared seller consumer is not fresh: ${stale}`);
  const stage5 = await assertSellerChainHandoff(world);
  const now = Date.now();
  await refreshFixtureWindow(world, stage5, now);

  const root = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-seller-child-')));
  const copy = join(root, 'consumer');
  cpSync(consumer, copy, { recursive: true });
  const packageRoot = join(copy, SELLER_PACKAGE), preparedBin = join(packageRoot, 'bin', 'dacs-seller.mjs');
  if (!existsSync(preparedBin) || !existsSync(join(copy, 'node_modules', 'better-sqlite3'))) {
    throw new Error('TEST the prepared consumer has no installed seller bin or dependency graph');
  }

  const caRoot = join(root, 'ca'), caFile = join(caRoot, 'ca.pem');
  const pki = createLoopbackTestCa(caRoot);
  writeFileSync(caFile, pki.ca, { mode: 0o600 });
  const leaf = pki.issue(Date.now() + 3_600_000, { san: 'IP:127.0.0.1' });
  const fixtureNode = await createSellerFixtureNode(world, { key: leaf.key, cert: leaf.cert });

  const records = join(packageRoot, RECORDS);
  const steward = railSteward(`TEST seller child ${now}`), rail = Buffer.from(canonicalize(steward.railAuthority()));
  writeFileSync(join(records, 'rail-record.json'), rail);
  writeFileSync(join(records, 'rail.sha256'), `${sha256Hex(rail)}\n`);
  writeFileSync(join(records, 'steward-public-key.json'), JSON.stringify({ stewardClaim: steward.stewardClaim, stewardPublicKey: steward.stewardPublicKey }));
  const deployer = testDeployerKey();
  const deployment = signedDeploymentRecord(shippedBuildEvidence({ endpoint: fixtureNode.endpoint, observedAt: now }), deployer.privateKey);
  writeFileSync(join(records, 'deployment-record.json'), deployment.bytes);
  writeFileSync(join(records, 'deployment.sha256'), deployment.digest);
  writeFileSync(join(records, 'deployer-public-key.json'), JSON.stringify(deployer.publicKey));
  const composition = join(packageRoot, 'src/cli/seller-composition.mjs'), qualification = join(packageRoot, 'src/devnet-demo/deployment-qualification.mjs');
  replaceOnce(composition, `'${PINNED_RAIL_SHA256}'`, `'${sha256Hex(rail)}'`);
  replaceOnce(composition, `'${PINNED_STEWARD_PUBLIC_KEY}'`, `'${steward.stewardPublicKey}'`);
  replaceOnce(qualification, `'${PINNED_DEPLOYMENT_SHA256}'`, `'${deployment.digest}'`);
  replaceOnce(qualification, `'${PINNED_DEPLOYER_PUBLIC_KEY}'`, `'${deployer.publicKey}'`);
  // New orders need a build with a proven execution window; only the host's read of the order deployment names it.
  replaceOnce(qualification, '\n  return { build, limit };\n', `\n  return { build: build && ${JSON.stringify(windowBuild)}, limit };\n`);

  writeConfig(world.dataDirectory, { ...world.config, rpcUrl: fixtureNode.endpoint, listener: { ...world.config.listener, port: await freePort() } });
  // The owned fixture has current signed evidence; the packaged child's clock needs no preload.
  const childEnv = { ...process.env, NODE_EXTRA_CA_CERTS: caFile, NODE_OPTIONS: stripImports(process.env.NODE_OPTIONS) };

  const spawnImpl = (executable, argv, options) => {
    assert.equal(executable, process.execPath);
    assert.deepEqual(argv, [PRODUCTION_BIN, 'start', '--data-dir', world.dataDirectory]);
    assert.equal(options.stdio.length, 3);
    assert.deepEqual(options.stdio.slice(0, 2), ['ignore', 'pipe']);
    assert.equal(typeof options.stdio[2], 'number');
    assert.equal(fstatSync(options.stdio[2]).mode & 0o777, 0o600, 'the stderr fd is 0600');
    const child = spawn(executable, [preparedBin, 'start', '--data-dir', world.dataDirectory], { stdio: options.stdio, env: childEnv });
    spawnImpl.lastChild = child;
    spawnImpl.lastExit = new Promise((resolve) => { child.once('exit', () => resolve()); });
    spawnImpl.onSpawn?.(child);
    return child;
  };
  spawnImpl.preparedDigest = sha256Hex(readFileSync(preparedBin));

  let disposal;
  const dispose = () => (disposal ??= (async () => {
    const child = spawnImpl.lastChild;
    if (child !== undefined && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), DISPOSE_KILL_WAIT_MS);
      try { await spawnImpl.lastExit; } finally { clearTimeout(timer); }
    }
    fixtureNode.close();
    rmSync(root, { recursive: true, force: true });
  })());
  t.after(dispose);
  return { productionBin: PRODUCTION_BIN, preparedBin, childEnv, spawnImpl, fixtureNode, dispose };
}
