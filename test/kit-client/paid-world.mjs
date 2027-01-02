import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { entropyToMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { deriveWalletIdentity } from '../../packages/dacs-seller/src/cli/node-identity.mjs';
import { contentHash, ed25519Sign, privateKeyFromSeed, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';
import { OFFLINE_AGREEMENT_MODE } from '@kynesyslabs/dacs-client';
import { purchaseSupport } from '../../packages/dacs-client/src/dacs/listing.mjs';
import { PASSPHRASE, keystoreOf, keystoreDir } from '../../packages/dacs-client/test/helpers/keystore-world.mjs';
import { createLoopbackTestCa } from '../../packages/dacs-client/test/helpers/loopback-test-ca.mjs';
import { SELLER_SESSION_KEY_FILE } from '../../packages/dacs-seller/src/cli/config.mjs';
import { readSellerSessionKey, runSessionKey } from '../../packages/dacs-seller/src/cli/session-key.mjs';
import { summaryFor } from '../../packages/dacs-seller/test/fixtures/listings.mjs';
import { sellerAgentCalls, sessionBuilds } from '../../packages/dacs-seller/test/helpers/cli-start-factory-stand-ins.mjs';
import { purchaseWorld } from '../../packages/dacs-seller/test/helpers/cli-start-purchase-world.mjs';
import { entryFor } from '../../packages/dacs-seller/test/helpers/enrollment-signing.mjs';
import { fetchAsHost } from '../../packages/dacs-seller/test/helpers/listener-host.mjs';
import { T0, jsonResponse, ok } from '../../packages/dacs-seller/test/helpers/seller-node-wallet-world.mjs';
import { createTerminalApproval } from '../../scripts/testnet-buy/approval.mjs';
import { composeTestnetBuyer, createInRunPassiveReadback } from '../../scripts/testnet-buy/buyer.mjs';
import { createRunLatch, openPurchasePolicy, validatePurchasePolicy } from '../../scripts/testnet-buy/limits.mjs';
import { COMMIT_WAIT_INTERVAL_MS, createRunRecord, readbackPurchase, runPurchase } from '../../scripts/testnet-buy/steps.mjs';
import { assertSellerChainHandoff, createSellerFixtureNode } from './seller-child.mjs';
import { createScriptedTerminal } from './testnet-buy-terminal.mjs';

const SESSION_PATHS = new Set(['begin', 'bootstrap', 'identity', 'commands'].map((route) => '/dacs/v1/sessions/' + route));
const DIRECTORY = 'https://directory.example.com';
const POLICY = { use: 'live-testnet', origin: 'https://shop.example.com', purpose: 'approve purchase', challengeTtlMs: 300_000, handoffTtlMs: 900_000 };

export function scriptedClock(world) {
  let elapsed = 0;
  const timers = new Map();
  return { now: () => elapsed, timers, clearTimer: (id) => timers.delete(id),
    setTimer(fn, ms) {
      // Only after prepare are these poll delays. The earlier fee read also has a five-second timeout.
      if (world.prepared.length > 0 && (ms === 2_000 || ms === COMMIT_WAIT_INTERVAL_MS)) { elapsed += ms; queueMicrotask(fn); }
      else timers.set(fn, elapsed + ms);
      return fn;
    },
    advance(ms) {
      elapsed += ms;
      for (const [fn, at] of timers) if (at <= elapsed) { timers.delete(fn); fn(); }
    } };
}

function answerBuyerReads(world) {
  const { node } = world;
  const prior = node.intercept;
  node.intercept = async (row) => {
    const { message, data } = row.body?.params[0] ?? {};
    // Delay inclusion until the active poll. The fixture then serves the actual broadcast and its confirmed block.
    if (world.reporting && message === 'getTransactionStatus' && node.applied.get(data.hash)?.content.type === 'native') {
      return jsonResponse(ok({ state: 'unknown' }));
    }
    if (message === 'getAddressInfo') return jsonResponse(ok({ balance: '1000000000000' }));
    if (message === 'getAddressNonce') {
      const owned = [...node.applied.values()].filter((tx) => tx.content.from === data.address);
      return jsonResponse(ok(Math.max(0, ...owned.map((tx) => tx.content.nonce))));
    }
    return prior(row);
  };
}

const INNER_READ = 'x-paid-world-inner';
/**
 * Gives every transaction sent from now on a block of its own, stamped with the time it was sent. Without this every block has
 * one fixed time, and the seller holds a delivery whose block is older than its own checks once a test moves the clock.
 */
export function stampBlocks(world) {
  const { node } = world, prior = node.intercept, numbers = new Map(), stamps = new Map();
  node.intercept = async (row) => {
    if (row.headers[INNER_READ]) return prior(row);
    const { message, data, extra } = row.body?.params?.[0] ?? {};
    const hash = extra === 'broadcastTx' ? data.response.data.transaction.hash : data?.hash;
    if (extra === 'broadcastTx' && !numbers.has(hash)) {
      numbers.set(hash, numbers.size + 2);
      stamps.set(numbers.get(hash), Math.floor(Date.now() / 1000));
    }
    if (message === 'getLastBlockNumber') return jsonResponse(ok(numbers.size + 1));
    const block = message === 'getBlockByNumber' && stamps.get(data.blockNumber);
    const confirm = extra === 'confirmTx' && Number.isSafeInteger(data?.content?.reference_block) ? data.content.reference_block : null;
    if (!block && confirm === null && !(['getTransactionStatus', 'getTxByHash'].includes(message) && numbers.has(hash))) return prior(row);
    // The world's own answer to this read, with only the block's number or time put in.
    const answer = await (await node.fetch(row.url, { method: 'POST', body: JSON.stringify(row.body), headers: { ...row.headers, [INNER_READ]: '1' } })).json();
    node.calls.splice(node.calls.findIndex(({ headers }) => headers[INNER_READ]), 1);
    if (block) answer.response.content.timestamp = block;
    else if (confirm !== null && answer.response?.data) answer.response.data.reference_block = confirm;
    else if (answer.response?.blockNumber !== undefined) answer.response.blockNumber = numbers.get(hash);
    return jsonResponse(answer);
  };
}

async function startDelegated(world) {
  const { config, dataDirectory } = world;
  await runSessionKey({ dataDirectory, stdout: { write() {} } });
  const encryptionKey = await readSellerSessionKey({ dataDirectory, filePath: config.delegatedSessions.encryptionKeyPath });
  const count = sellerAgentCalls().length;
  try {
    const started = await world.start({ delegatedSessions: { encryptionKey } });
    assert.ok(started.host.sessions);
    assert.equal(sellerAgentCalls().length, count + 1);
    const builds = sessionBuilds.filter(({ args }) => args[0].lease.dataDirectory === dataDirectory);
    assert.equal(builds.length, 1);
    assert.equal(builds[0].args[0].walletSession, started.walletSession);
    return started;
  } finally { encryptionKey.fill(0); }
}

async function chainListing(world) {
  const { listing, reference } = await assertSellerChainHandoff(world, world.node);
  const support = purchaseSupport(listing, listing?.pricing?.kind === 'negotiable' ? 'rfq' : undefined);
  assert.equal(support.supported, true, support.reasons.join('; '));
  return { transactable: true, listingId: listing.listingId, version: listing.listingVersion, seller: world.signer.claim,
    contentHash: contentHash(listing), anchor: { kind: 'storage-program', locator: reference.nativeAddress },
    listing, ...(Object.hasOwn(support, 'price') ? { price: support.price } : {}), payee: support.payee, checks: [], evidence: {} };
}

function transport(world) {
  const { verification, started, node, config, directory, relay } = world, { directoryOrigin } = world.options;
  const forward = fetchAsHost({ authority: new URL(config.publicOrigin).host });
  const summary = { ...summaryFor(verification.listing, verification.anchor.locator, { observedAt: T0 }),
    transactionReadiness: { disposition: 'unassessed', reason: 'not assessed' }, catalogObservedAt: T0 };
  return async (url, init = {}) => {
    const { pathname: path, origin, search } = new URL(url);
    const call = { origin, path, method: init.method ?? 'GET' };
    world.calls.push(call);
    if (origin === new URL(relay.endpoint).origin) {
      assert.ok((call.method === 'POST' && path === '/') || (call.method === 'GET' && path.startsWith('/storage-program/stor-')));
      return node.fetch(url, init);
    }
    if (origin === directoryOrigin) {
      assert.equal(call.method, 'GET');
      if (directory.status === 'absent') {
        return path === '/api/dacs/listings' ? Response.json({ listings: [] }) : Response.json({}, { status: 404 });
      }
      if (path === '/api/dacs/listings') return Response.json({ listings: [{ ...summary, status: directory.status }] });
      if (path.startsWith('/api/dacs/listings/')) return Response.json(verification.listing);
    }
    if (origin === config.publicOrigin) {
      assert.ok((call.method === 'GET' && path === '/.well-known/dacs-seller.json')
        || (call.method === 'POST' && (SESSION_PATHS.has(path)
          || String(url) === config.publicOrigin + DACS_SELLER_SESSION_PATHS.replies)));
      world.sellerCalls.push(call);
      const response = await forward(started.host.url + path + search, init);
      call.status = response.status;
      return response;
    }
    throw new Error(`unexpected fixture route ${origin}${path}`);
  };
}

// Approves each prompt it is shown, after `world.beforeApprove(prompt)` when a test sets one.
function approvingTerminal(world) {
  const terminal = createScriptedTerminal();
  const write = terminal.output.write;
  terminal.output.write = (chunk) => {
    const match = /^(.*)\n(?:Highest fee: \d+ OS\. [^\n]*\n)?SHA-256 ([0-9a-f]{64})\nType APPROVE/m.exec(chunk);
    if (match) {
      const prompt = JSON.parse(match[1]), approve = () => terminal.send('APPROVE ' + match[2]);
      world.prompts.push(prompt);
      assert.equal(sha256Hex(match[1]), match[2]);
      if (world.beforeApprove) void world.beforeApprove(prompt).then(approve);
      else queueMicrotask(approve);
    }
    return write(chunk);
  };
  return terminal;
}

/** Counts calls on the passive member opened by this buyer. Service errors propagate. */
export function countedPassive(world, member) {
  const { service } = member;
  return { service: { ...service, verifyDeal(input) {
    world.passive.push(input.operationId);
    return service.verifyDeal(input);
  }, status(account, id, token) {
    world.status.push(id);
    return service.status(account, id, token);
  } } };
}

/** Observes the package service's actual prepare and verification results. */
export function observeBuyer(world, buyer) {
  const { service } = buyer;
  return { ...buyer, service: { ...service, async prepare(input) {
    const result = await service.prepare(input);
    world.prepared.push(result.operation);
    return result;
  }, async reportWalletResult(input) {
    world.reporting = true;
    try {
      return await service.reportWalletResult(input);
    } finally { world.reporting = false; }
  }, async verifyDeal(input) {
    const answer = await service.verifyDeal(input);
    world.active.push(answer);
    return answer;
  } } };
}

async function openBuyer(t, world) {
  const { options, verification, config } = world;
  await mkdir(options.stateDir, { mode: 0o700 });
  await openPurchasePolicy({ stateDir: options.stateDir, mode: 'buy', policy: options.purchasePolicy });
  const buyer = observeBuyer(world, await composeTestnetBuyer(options));
  t.after(() => buyer.close());
  buyer.registerVerifiedSeller(verification, { publicOrigin: config.publicOrigin });
  return buyer;
}

/**
 * Starts a delegated seller and one shared chain. Returns the buyer inputs and observers or rejects on setup failure.
 * `receiptFeeCeilings` replaces what the seller reserves for fees; the buyer refuses to pay a fee above that reservation.
 * With `network` (own-network-world.mjs) both parties run on that private network, and the caller has set the clock to T0.
 */
export async function createPaidWorld(t, { seams, refused = false, receiptFeeCeilings, network = null, sellerApproval, onSigned, onInnerSign }) {
  const root = await mkdtemp(join(tmpdir(), 'paid-world-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  // The default keystore and seller fixtures use the same mnemonic. A buyer cannot buy from itself.
  const phrase = entropyToMnemonic(new Uint8Array(32).fill(7), wordlist);
  const { address: buyerAddress, privateKey } = await deriveWalletIdentity(phrase);
  try {
    // A prior domain registration by this fixture buyer, independent of the session signature.
    if (network?.domainProof) {
      const account = buyerAddress.slice(2);
      const message = Buffer.from('dacs-domain:v1:buyer.example.com:' + account);
      network.domainProof(account, Buffer.from(ed25519Sign(message, privateKeyFromSeed(privateKey.subarray(0, 32)))).toString('hex'));
    }
  } finally { privateKey.fill(0); }
  const nativeSignatures = [], signedTransactions = [];
  const world = await purchaseWorld(t, { network, onInnerSign,
    config: (config) => ({ ...config, ...network?.config, delegatedSessions: { encryptionKeyPath: join(config.dataDirectory, SELLER_SESSION_KEY_FILE) },
      ...(receiptFeeCeilings && { receiptFeeCeilings }), ...(sellerApproval && { sellerApproval }) }),
    onSigned(tx) {
      signedTransactions.push(structuredClone(tx));
      if (tx.content.type === 'native') nativeSignatures.push(tx.hash);
      return onSigned?.(tx);
    },
  });
  assert.notEqual(buyerAddress, world.signer.address);
  // A private node is asked directly at its own address; only the public one needs a trusted certificate.
  let relay = network, caFile = null;
  if (!network) {
    const pki = createLoopbackTestCa(join(root, 'ca'));
    caFile = join(root, 'ca.pem');
    await writeFile(caFile, pki.ca, { mode: 0o600 });
    relay = await createSellerFixtureNode(world, pki.issue(Date.now() + 3_600_000, { san: 'IP:127.0.0.1' }));
    t.after(() => relay.close());
  }
  const now = () => T0 + world.wall.offsetMs;
  if (!network) t.mock.method(Date, 'now', now);
  const verification = await chainListing(world);
  const directory = { status: 'active', set(status) { this.status = status; } };
  Object.assign(seams, { verification, directory, refused, freshAnswer: null });
  world.nodeCreates = new Set();
  seams.nodeCreate = (address) => {
    const matches = world.node.broadcasts.filter((tx) => tx.content.type === 'storageProgram'
      && tx.content.data[1].metadata.logicalAddress === address && world.node.applied.has(tx.hash));
    if (matches.length !== 1) return undefined;
    world.nodeCreates.add(matches[0].content.data[1].metadata.artifactKind);
    return structuredClone(matches[0]);
  };
  answerBuyerReads(world);
  const started = await startDelegated(world);
  world.prompts = [];
  const terminal = approvingTerminal(world);
  const clock = scriptedClock(world), latch = createRunLatch();
  const sellerEnrollmentFile = join(root, 'enrollment.json');
  await writeFile(sellerEnrollmentFile, JSON.stringify({ entries: [(network?.entryFor ?? entryFor)(world.signer.claim)] }), { mode: 0o600 });
  const { listingId, version, seller } = verification;
  Object.assign(world, { started, caFile, root, terminal, clock, relay, directory, verification, nativeSignatures, signedTransactions,
    prepared: [], active: [], passive: [], status: [], calls: [], sellerCalls: [] });
  world.manual.answer = (shown) => shown.request.content.jobId === world.prepared[0]?.terms.protocol.jobId;
  world.options = { stateDir: join(root, 'buyer'), rpcUrl: relay.endpoint, transportAuthority: 'vector-authority',
    keystorePath: keystoreDir(t).file(keystoreOf(phrase)), passphrase: PASSPHRASE, buyerAddress, feeCeilingOs: '18000000000',
    paymentInclusionMarginMs: 180_000, latch,
    approval: createTerminalApproval({ ...terminal, latch }), clock, now, directoryOrigin: network?.config.directoryOrigin ?? DIRECTORY,
    purchasePolicy: validatePurchasePolicy({ ...POLICY, ...(network && { origin: network.policyOrigin }) }), sellerEnrollmentFile, selection: { listingId, version, seller } };
  world.options.fetchImpl = transport(world);
  Object.assign(globalThis, { __dacsTestnetBuyFetchImpl: world.options.fetchImpl, __dacsTestnetBuyClock: clock });
  t.after(() => { delete globalThis.__dacsTestnetBuyFetchImpl; delete globalThis.__dacsTestnetBuyClock; });
  t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected global fetch'); });
  world.open = () => openBuyer(t, world);
  world.selection = (buyer) => ({ ...world.options.selection, accountId: buyer.accountId, walletAddress: buyer.walletAddress,
    publicEndpoint: world.config.publicOrigin, idempotencyKey: 'TEST-paid-purchase', protocol: OFFLINE_AGREEMENT_MODE });
  world.run = async () => {
    const buyer = await world.open();
    const passiveReadback = countedPassive(world, createInRunPassiveReadback(buyer));
    const record = createRunRecord(new Date(now()).toISOString());
    await runPurchase({ buyer, passiveReadback, latch, record, selection: world.selection(buyer), clock });
    return { buyer, record };
  };
  world.readback = (buyer) => readbackPurchase({ service: buyer.openPassiveService(), clock, ...buyer.soleRetainedPurchase() });
  return world;
}

/** Asserts that a passive read proves payment only. */
export function assertPaymentOnly(rows) {
  assert.deepEqual(rows, [{ read: 'verify-deal', result: 'verified', code: 'payment_only' },
    { read: 'status', result: 'unknown', code: 'stored_status_only' }]);
}

/** Checks the active delivery and passive evidence against the node's applied transactions. */
export function assertPaidResult(world, record) {
  assert.equal(record.success, true, JSON.stringify(record.steps));
  assert.equal(world.prepared.length, 1);
  assert.equal(record.purchaseId, world.prepared[0].id);
  assert.equal(world.active.at(-1)?.verification.outcome, 'verified');
  assert.equal(world.active.at(-1).operation.status, 'settled_verified');
  assert.ok(['delivery-ready', 'delivered'].includes(world.active.at(-1).operation.state.protocol.stage));
  assert.deepEqual(world.passive, [record.purchaseId]);
  assert.deepEqual(world.status, [record.purchaseId]);
  assertPaymentOnly(record.readback);
  assert.ok(world.manual.asked.length > 0);
  for (const ask of world.manual.asked) assert.equal(ask.request.content.jobId, world.prepared[0].terms.protocol.jobId);
  const purchases = [...world.node.applied.values()].filter((tx) => tx.content.type === 'native'
    || ['Agreement', 'FinalityCommitmentRecord'].includes(tx.content.data[1].metadata?.artifactKind));
  assert.equal(purchases.length, 3);
  assert.deepEqual(record.transactions.map(({ hash }) => hash).sort(), purchases.map(({ hash }) => hash).sort());
}
