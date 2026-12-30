// Whole purchases on a private network profile with the driver's real buyer and the real seller: Listing, review, Agreement, commitment,
// payment, delivery and receipt. The node answers recorded replies of a real private node. No other network, no funds.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { register } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { canonicalize } from '@kynesyslabs/dacs';
import { installFactoryStandIns } from '../../packages/dacs-seller/test/helpers/cli-start-factory-stand-ins.mjs';

installFactoryStandIns();
// The seller's pinned HTTPS connector is exchanged for one that reaches the seller of this process.
register('./testnet-buy-https-loader.mjs', import.meta.url, { data: { url: new URL('../../packages/dacs-client/src/dacs/seller-https-connector.mjs', import.meta.url).href } });
const { createPaidWorld, assertPaymentOnly } = await import('./paid-world.mjs');
const { SIGNATURE_DOMAIN, ownPaidNetwork } = await import('./own-network-world.mjs');
const { readSellerSessionKey } = await import('../../packages/dacs-seller/src/cli/session-key.mjs');
const { BARE_HASH_DOMAIN } = await import('../../packages/dacs-seller/src/dacs/signature-domain.mjs');
const { verifyTransactionSignature } = await import('../../packages/dacs-seller/src/dacs/transaction-signature.mjs');

let world;

const PURCHASE_WRITES = ['CompositeVerificationRecord', 'CompositeVerificationRecord', 'Agreement', 'FinalityCommitmentRecord', 'native', 'SettlementEvidence', 'Deliverable'];
const kindOf = ({ content }) => (content.type === 'native' ? 'native' : content.data[1].metadata.artifactKind);

// `onCall(call, network)`, when given, runs before the node answers a call; it moves the node's head with `network.blocksLater`.
async function paidWorldOf(t, { onCall = null } = {}) {
  const own = await ownPaidNetwork(t), { network } = own;
  world = undefined;
  const install = (node) => {
    network.install(node);
    const { fetch } = node;
    if (onCall) node.fetch = async (url, init) => {
      const call = init?.body && JSON.parse(init.body).params[0];
      if (call) onCall(call, network);
      return fetch(url, init);
    };
  };
  world = await own.run(() => createPaidWorld(t, { seams: {}, network: { ...network, install } }));
  return own;
}

function savedRows(name, query) {
  const db = new DatabaseSync(join(world.options.stateDir, name), { readOnly: true });
  try { return db.prepare(query).all().map((row) => ({ ...row })); } finally { db.close(); }
}
const written = () => ({ prompts: world.prompts.length, signed: world.signedTransactions.length, sent: world.node.broadcasts.length });

test('a whole purchase on a private network signs and sends one payment for one delivery, each write in the network\'s own signature domain', async (t) => {
  const own = await paidWorldOf(t), { rig } = own, { node, options: { stateDir } } = world;
  const { record } = await own.run(() => world.run());
  assert.equal(record.success, true, JSON.stringify(record.steps));

  assert.deepEqual(node.broadcasts.map(kindOf), ['Listing', ...PURCHASE_WRITES]);
  assert.deepEqual(world.signedTransactions.map(kindOf), PURCHASE_WRITES);
  assert.equal(new Set(node.broadcasts.map(({ hash }) => hash)).size, node.broadcasts.length);
  for (const { hash, content, signature } of node.broadcasts) {
    const verifies = (domain) => verifyTransactionSignature({ address: content.from_ed25519_address, hash, signature: signature.data, domain });
    assert.deepEqual([verifies(SIGNATURE_DOMAIN), verifies(BARE_HASH_DOMAIN)], [true, false], kindOf({ content }));
    if (content.type !== 'native') assert.equal(content.chainIdentity, rig.chain.genesisHash);
  }
  assert.equal(world.active.at(-1).verification.outcome, 'verified');
  assert.deepEqual(record.transactions.map(({ hash }) => hash), node.broadcasts.filter((tx) => ['Agreement', 'FinalityCommitmentRecord', 'native'].includes(kindOf(tx))).map(({ hash }) => hash));
  assertPaymentOnly(record.readback);
  // Four message signatures and the two writes that take from the buyer's wallet, each asked once.
  assert.deepEqual(world.prompts.map(({ method, content }) => content?.artifactKind ?? content?.action ?? method), ['sign', 'sign', 'sign', 'sign', 'Agreement', 'sign', 'native DEM transfer']);

  // Every record the driver saves names the profile.
  assert.deepEqual(JSON.parse(await readFile(join(stateDir, 'purchase-policy.json'), 'utf8')).networkProfile, rig.stamp);
  const mark = canonicalize(rig.stamp);
  assert.deepEqual(savedRows('purchases.sqlite', 'SELECT stamp FROM dacs_purchase_network'), [{ stamp: mark }]);
  assert.deepEqual(savedRows('wallet-journal.sqlite', "SELECT value FROM meta WHERE key = 'network_profile'"), [{ value: mark }]);
});

/** Stops the seller and starts it again over its own files, reached at the same address by the same buyer. */
async function restartSeller() {
  await world.started.close();
  const encryptionKey = await readSellerSessionKey({ dataDirectory: world.dataDirectory, filePath: world.config.delegatedSessions.encryptionKeyPath });
  try { Object.assign(world.started, await world.start({ delegatedSessions: { encryptionKey } })); } finally { encryptionKey.fill(0); }
}

/** Before the buyer's first request to the seller for which `due()` holds, runs `work` once. Returns the count of runs. */
function beforeSellerRequest(due, work) {
  const forward = world.options.fetchImpl, runs = { count: 0 };
  world.options.fetchImpl = globalThis.__dacsTestnetBuyFetchImpl = async (url, init) => {
    if (runs.count === 0 && new URL(url).origin === world.config.publicOrigin && due()) {
      runs.count++;
      await work();
    }
    return forward(url, init);
  };
  return runs;
}

/** One payment, one record of it and one delivery, each approved, signed and sent once, and a verified delivery at the buyer. */
function assertDeliveredOnce(own, record) {
  assert.equal(record.success, true, JSON.stringify(record.steps));
  assert.equal(world.active.at(-1).verification.outcome, 'verified');
  assert.deepEqual(world.node.broadcasts.map(kindOf), ['Listing', ...PURCHASE_WRITES]);
  assert.deepEqual(world.signedTransactions.map(kindOf), PURCHASE_WRITES);
  assertPaymentOnly(record.readback);
  // No approval names a block: the wallet fills it in while it signs.
  const approvals = own.run(() => world.ledger()).rows.filter(({ signAuthorized, artifactKind }) => signAuthorized && artifactKind === 'SettlementEvidence');
  assert.deepEqual(approvals.map(({ retained, confirmed, outcome }) => [retained, confirmed, outcome]), [[true, 'approved', 'spent']]);
  for (const { request } of own.run(() => world.ledger()).rows.filter((row) => row.request)) assert.equal(Object.hasOwn(request.content, 'referenceBlock'), false);
}

const isPaid = () => world.node.broadcasts.some((tx) => kindOf(tx) === 'native');

test('a seller that stops after the payment was sent and before it recorded it starts again, records that payment and delivers once', async (t) => {
  const own = await paidWorldOf(t), restarts = beforeSellerRequest(isPaid, restartSeller);
  const { record } = await own.run(() => world.run());
  assert.equal(restarts.count, 1);
  assertDeliveredOnce(own, record);
});

test('a seller that stops with its payment evidence approved and signed but not confirmed sends that same transaction after a restart and delivers once', async (t) => {
  const own = await paidWorldOf(t), { node } = world, prior = node.intercept, asked = [];
  node.intercept = async (row) => {
    const { extra, data } = row.body?.params?.[0] ?? {};
    if (extra === 'confirmTx' && kindOf(data) === 'SettlementEvidence') {
      asked.push(data.hash);
      if (asked.length === 1) throw new Error('TEST-confirmation-lost');
    }
    return prior(row);
  };
  const restarts = beforeSellerRequest(() => asked.length === 1, restartSeller);
  const { record } = await own.run(() => world.run());
  assert.equal(restarts.count, 1);
  assertDeliveredOnce(own, record);
  assert.deepEqual([...new Set(asked)], [node.broadcasts.find((tx) => kindOf(tx) === 'SettlementEvidence').hash]);
});

const isHeightRead = ({ message }) => message === 'getLastBlockNumber';
const blockOf = (kind) => world.node.broadcasts.find((tx) => kindOf(tx) === kind).content.reference_block;
const isPromptFor = (kind, { content }) => (content?.artifactKind ?? content?.action) === (kind === 'native' ? 'native DEM transfer' : kind);
const promptsFor = (kind) => world.prompts.filter((prompt) => isPromptFor(kind, prompt));

test('a purchase completes while the node is one block further at every read of its height: each write is approved, signed and sent once', async (t) => {
  const own = await paidWorldOf(t, { onCall: (call, network) => { if (isHeightRead(call)) network.blocksLater++; } });
  const { record } = await own.run(() => world.run());
  assertDeliveredOnce(own, record);
  const blocks = world.node.broadcasts.map(({ content }) => content.reference_block);
  assert.deepEqual(blocks, [...new Set(blocks)].sort((a, b) => a - b));
  assert.equal(world.prompts.length, 7);
});

/**
 * A world that runs `move(network)` once at one moment of the buyer's write `kind`: `approval`, while the operator is asked and so before the
 * permit; `signature`, at the height read that the wallet makes for the key, after the SDK chose its height and the permit was used; or
 * `confirmation`, after the signature and before the node answers for it. `every` repeats it at each later height read for the key.
 */
async function movedAt(t, kind, moment, move, { every = false } = {}) {
  let approved = false, reads = 0, moves = 0;
  const run = (network) => { moves++; move(network); };
  const own = await paidWorldOf(t, { onCall: (call, network) => {
    if (moment === 'confirmation' && call.extra === 'confirmTx' && kindOf(call.data) === kind && moves === 0) run(network);
    // The wallet reads the height once before its pass. Each try then reads it twice: the SDK chooses its height, and the wallet checks it for the key.
    if (moment === 'signature' && approved && isHeightRead(call) && ++reads > 1 && reads % 2 === 1 && (every || moves === 0)) run(network);
  } });
  world.beforeApprove = async (prompt) => {
    if (!isPromptFor(kind, prompt)) return;
    approved = true;
    if (moment === 'approval') run(own.network);
  };
  return { own, moves: () => moves };
}
const later = (count) => (network) => { network.blocksLater += count; };

test('payment: blocks that arrive while the operator is asked change nothing that was approved, and the payment names the new height', async (t) => {
  const { own, moves } = await movedAt(t, 'native', 'approval', later(20));
  const { record } = await own.run(() => world.run());
  assert.equal(moves(), 1);
  assertDeliveredOnce(own, record);
  assert.equal(promptsFor('native').length, 1);
  assert.equal(blockOf('native') - blockOf('Listing'), 20);
});

// Up to five blocks the chosen height is kept. Further behind, the wallet takes the new height before the key was used.
for (const [kind, count, named] of [['Agreement', 6, 6], ['native', 5, 0], ['native', 6, 6]]) {
  test(`${kind}: ${count} blocks between the permit and the key still give one approval, one signature and one send`, async (t) => {
    const { own, moves } = await movedAt(t, kind, 'signature', later(count));
    const { record } = await own.run(() => world.run());
    assert.equal(moves(), 1);
    assertDeliveredOnce(own, record);
    assert.equal(promptsFor(kind).length, 1);
    assert.equal(blockOf(kind) - blockOf('Listing'), named);
  });
}

test('payment: a node that is six blocks further at both tries gets nothing signed or sent', async (t) => {
  const { own, moves } = await movedAt(t, 'native', 'signature', later(6), { every: true }), before = PURCHASE_WRITES.slice(0, PURCHASE_WRITES.indexOf('native'));
  const { record } = await own.run(() => world.run());
  assert.equal(moves(), 2);
  assert.deepEqual(record.steps.slice(-2), [{ step: 'payment-handoff', outcome: 'refused', code: 'paid_approval_height' }, { step: 'readback', outcome: 'incomplete' }]);
  assert.deepEqual(world.signedTransactions.map(kindOf), before);
  assert.deepEqual(world.node.broadcasts.map(kindOf), ['Listing', ...before]);
  assert.equal(promptsFor('native').length, 1);
});

test('payment: ten blocks after the signature the node still takes the same signed bytes', async (t) => {
  const { own, moves } = await movedAt(t, 'native', 'confirmation', later(10));
  const { record } = await own.run(() => world.run());
  assert.equal(moves(), 1);
  assertDeliveredOnce(own, record);
  assert.equal(blockOf('native'), blockOf('Listing'));
});

for (const [kind, step, code] of [['Agreement', 'agreement-submit', 'agreement_commit_pending'], ['native', 'payment-handoff', 'confirm_rejected']]) {
  test(`${kind}: eleven blocks after the signature the node refuses it, and no second one is signed or sent`, async (t) => {
    const { own, moves } = await movedAt(t, kind, 'confirmation', later(11)), index = PURCHASE_WRITES.indexOf(kind);
    const { record } = await own.run(() => world.run());
    assert.equal(moves(), 1);
    assert.deepEqual(record.steps.slice(-2), [{ step, outcome: 'refused', code }, { step: 'readback', outcome: 'incomplete' }]);
    assert.deepEqual(world.signedTransactions.map(kindOf), PURCHASE_WRITES.slice(0, index + 1));
    assert.deepEqual(world.node.broadcasts.map(kindOf), ['Listing', ...PURCHASE_WRITES.slice(0, index)]);
    assert.equal(promptsFor(kind).length, 1);
  });
}

test('a payment approved under a profile that ends before its signature is neither signed nor sent, and nothing is saved afterwards', async (t) => {
  const own = await paidWorldOf(t), writes = PURCHASE_WRITES.slice(0, PURCHASE_WRITES.indexOf('native'));
  let ends = 0;
  world.beforeApprove = async ({ content }) => {
    if (content?.action !== 'native DEM transfer') return;
    ends++;
    // The profile's end waits for the write in progress, so it is not awaited here.
    void own.close();
    await new Promise((resolve) => { setImmediate(resolve); });
  };
  const { buyer, record } = await own.run(() => world.run());
  assert.equal(ends, 1, JSON.stringify(record.steps));
  assert.deepEqual(record.steps.slice(-2), [{ step: 'payment-handoff', outcome: 'refused', code: 'rig_profile_invalid' }, { step: 'readback', outcome: 'incomplete' }]);
  assert.deepEqual(world.signedTransactions.map(kindOf), writes);
  assert.deepEqual(world.node.broadcasts.map(kindOf), ['Listing', ...writes]);

  const saved = () => ({ ...written(), operations: savedRows('purchases.sqlite', 'SELECT * FROM operations'), journal: savedRows('wallet-journal.sqlite', 'SELECT * FROM records ORDER BY seq') });
  const after = saved();
  await buyer.close();
  await world.started.close();
  assert.deepEqual(saved(), after);
});
