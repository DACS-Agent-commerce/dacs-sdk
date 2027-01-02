import { networkInfo } from './helpers/network-info.mjs';
import { assertReleased as assertStorageReleased } from './helpers/used-number-node.mjs';
// A retained write beside another transaction of the same account number: in whatever form that one is signed, shown or kept, the write stays
// held, and it ends once its own blocks show that it can never run. The real transport and durable journal run against a scripted TEST
// node. No network, chain or funds.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nativePaymentContent, signedCreateContent, signedTransaction } from '../../../test/helpers/node-transaction-answer.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import { boundedCreateWorld } from './helpers/native-create-boundary.mjs';
import { JOB_IDS, NOW } from './helpers/native-create-world.mjs';
import { releaseNetworkInfo } from './helpers/network-info.mjs';
import { assertHeld as assertPending, assertReleased, block, BLOCK, domainPrefix, envelope, keepSentPayment, LAST_RUN, NUMBER, prove, PROVEN, REFERENCE, rowsOf, STRANGER, usedNumber } from './helpers/used-number-node.mjs';

const CHAIN_ID = 1, OTHER_CHAIN_ID = 2;
const BARE = '', PREFIXED = domainPrefix(CHAIN_ID);
const stranger = createEphemeralWallet();
const ed25519 = (data) => ({ type: 'ed25519', data });
// The node's network information: the signature domain active from `activationHeight` on, or not active.
const activeFrom = (activationHeight) => envelope(200, releaseNetworkInfo(true, CHAIN_ID, activationHeight), null);
const INACTIVE = envelope(200, releaseNetworkInfo(false, CHAIN_ID), null);
const contentChange = (change) => (answer) => ({ ...answer, content: { ...answer.content, ...change(answer.content) } });

// The retained writes: each is signed by `signHex` over `prefix` and its hash, at the block REFERENCE, and kept as sent.
const WRITES = {
  async 'a storage CREATE'(c, prefix, signHex) {
    const { content } = await c.world.makeCreate(JOB_IDS[0], NUMBER), tx = signedTransaction(signedCreateContent(content, { referenceBlock: REFERENCE }), signHex, prefix);
    await c.world.retain(tx, 'broadcast-accepted');
    return tx;
  },
  async 'a payment'(c, prefix, signHex) {
    const { address } = c.world.wallet;
    const tx = signedTransaction({ ...nativePaymentContent({ from: address, to: STRANGER, amount: '2', nonce: NUMBER, timestamp: NOW }), reference_block: REFERENCE }, signHex, prefix);
    await keepSentPayment(c, tx);
    return tx;
  },
};

// A retained write and a node that shows another payment of the wallet, signed over `other` and its hash. By default the node's
// signature domain is active from the first block when either is signed with a chain id, and not active otherwise.
// `signer` signs the retained write in place of the wallet.
async function retained(t, write, { held = BARE, other = held, network = held === BARE && other === BARE ? INACTIVE : activeFrom(0), signer } = {}) {
  const c = await boundedCreateWorld(t), { signHex } = c.world.wallet, tx = await WRITES[write](c, held, signer ?? signHex), node = usedNumber(c, { named: true });
  return { c, tx, node: Object.assign(node, { prefix: other, network }), signHex };
}
// `row` as a wallet keeps it that names no binding.
function withoutBinding(row) {
  const unbound = { ...row };
  delete unbound.networkBinding;
  return unbound;
}
// The wallet's own row of `signed`. `change` gets the row that names the retained write's binding.
async function keepOwn({ c, tx }, signed, change = (row) => row) {
  const [{ networkBinding }] = await rowsOf(c, tx);
  await c.journal.put(`devnet/native-transfer/${signed.hash}`, change({ hash: signed.hash, nonce: signed.content.nonce, stage: 'observed', signedTransaction: signed, networkBinding }));
}
async function assertHeld({ c, tx }, consumedByHash, message) {
  await assertPending(c, tx, consumedByHash, message);
  assert.deepEqual(c.world.sent, { confirms: [], broadcasts: [] }, `${message}: nothing is sent`);
}
// The account number was used by a transaction with another sender and the wallet's own key. Who used it stays open, so the retained write is
// held also once its last block has passed: nothing is signed, sent, ended or freed.
async function assertStaysHeld(t, { c, tx, node }, message) {
  const sign = t.mock.method(c.world.wallet, 'signHex');
  for (const head of [LAST_RUN, PROVEN - 1, PROVEN, PROVEN + 50]) {
    node.head = head;
    node.requests.length = 0;
    assert.equal((await prove(c, tx, node.hash)).disposition, 'pending', `${message}: block ${head}`);
    for (const row of await rowsOf(c, tx)) assert.deepEqual([row.stage, row.failure, row.signedTransaction.hash], ['broadcast-accepted', undefined, tx.hash], `${message}: block ${head}`);
    const asked = head < PROVEN ? [] : ['number', 'status other', 'body other'];
    assert.deepEqual(node.requests.filter(name => ['number', 'status other', 'body other'].includes(name)), asked, `${message}: block ${head}`);
  }
  assert.equal(sign.mock.callCount(), 0, `${message}: nothing is signed`);
  assert.deepEqual(c.world.sent, { confirms: [], broadcasts: [] }, `${message}: nothing is sent`);
  sign.mock.restore();
}

// The member orders the wallet signs its other writes in: a payment it approved, with its members sorted, and a payment evidence.
const APPROVED_ORDER = ['amount', 'data', 'from', 'nonce', 'timestamp', 'to', 'transaction_fee', 'type', 'from_ed25519_address', 'gcr_edits', 'reference_block'];
const EVIDENCE_ORDER = ['type', 'from', 'to', 'amount', 'data', 'nonce', 'timestamp', 'transaction_fee', 'network', 'chainIdentity', 'from_ed25519_address', 'gcr_edits', 'reference_block'];
const inOrder = (order, content) => Object.fromEntries(order.map((member) => [member, content[member]]));
// The retained write is held beside the other transaction, also while the node shows that one with another receiver, another reference
// block or none, and ends by its own blocks. `kept`: the wallet keeps the other transaction itself.
async function assertEndsByItsOwnBlocks(world, kept, message) {
  const { c, tx, node } = world;
  if (kept) await keepOwn(world, node.signed());
  for (const change of [contentChange(() => ({ to: `0x${'6'.repeat(64)}` })), (answer) => ({ ...answer, attrs: { reference_block: 6 } }), (answer) => ({ ...answer, attrs: {} })]) {
    node.serve = change;
    await assertHeld(world, node.hash, message);
  }
  node.serve = (answer) => answer;
  await assertReleased(c, tx, node, message);
}

const WRONG_ANSWERS = {
  'no signature': (answer) => ({ ...answer, signature: null }),
  'a signature without its bytes': (answer) => ({ ...answer, signature: { type: 'ed25519' } }),
  'a signature of another type': (answer) => ({ ...answer, signature: { ...answer.signature, type: 'falcon' } }),
  'a signature by another wallet': (answer) => ({ ...answer, signature: ed25519(stranger.signHex(answer.hash)) }),
  'a signature of the wallet over another hash': (answer, signHex) => ({ ...answer, signature: ed25519(signHex('f'.repeat(64))) }),
  'another amount': contentChange(({ amount }) => ({ amount: amount + 1 })),
  'another receiver': contentChange(() => ({ to: `0x${'6'.repeat(64)}` })),
  'another time': contentChange(({ timestamp }) => ({ timestamp: String(Number(timestamp) + 1) })),
  'one more edit': contentChange(({ gcr_edits: edits }) => ({ gcr_edits: [...edits, { type: 'balance', operation: 'remove', account: STRANGER, amount: 1 }] })),
  'one more member': contentChange(() => ({ memo: 'TEST' })),
  'no content': (answer) => ({ ...answer, content: null }),
};

// Genuine transactions that did not use the number, each shown with content that says it did.
const WRONG_TRANSACTIONS = {
  'an older transaction of the wallet shown at the number': { genuine: { nonce: NUMBER - 1 }, shown: () => ({ nonce: String(NUMBER) }) },
  'a transaction without a number edit shown with one': { genuine: { gcr_edits: [] }, shown: (from) => ({ gcr_edits: nativePaymentContent({ from }).gcr_edits.filter(edit => edit.type === 'nonce') }) },
  'a storage write shown as a payment': { genuine: { type: 'storageProgram', data: ['storageProgram', {}] }, shown: () => ({ type: 'native' }) },
  'a transaction of another wallet shown as its own': { genuine: { from: stranger.address, from_ed25519_address: stranger.address }, shown: (from) => ({ from, from_ed25519_address: from }),
    signature: ({ hash }) => ({ signature: ed25519(stranger.signHex(hash)), ed25519_signature: null }) },
};

test('a competing payment with or without the account owner leaves the held payment to its own block proof', async (t) => {
  const world = await retained(t, 'a payment'), { c, tx, node } = world;
  const complete = node.content;
  node.content = { ...complete };
  delete node.content.from_ed25519_address;
  await assertHeld(world, node.hash, 'the signing key alone does not name the account');
  node.content = complete;
  await assertReleased(c, tx, node, 'the signed payment names the account');
});

for (const write of Object.keys(WRITES)) {
  test(`${write} stays held whatever content and signature the node shows for the other transaction, and ends by its own blocks`, async (t) => {
    for (const [name, change] of Object.entries(WRONG_ANSWERS)) await t.test(name, async (t) => {
      const world = await retained(t, write), { c, tx, node, signHex } = world;
      node.serve = (answer) => change(answer, signHex);
      await assertHeld(world, node.hash, name);
      node.serve = (answer) => answer;
      await assertReleased(c, tx, node, 'the same call after the right answer');
    });
  });

  test(`${write} stays held when the node shows another transaction with changed content`, async (t) => {
    for (const [name, { genuine, shown, signature }] of Object.entries(WRONG_TRANSACTIONS)) await t.test(name, async (t) => {
      const world = await retained(t, write), { c, tx, node } = world;
      Object.assign(node.content, genuine);
      node.serve = (answer) => ({ ...answer, ...signature?.(answer), content: { ...answer.content, ...shown(node.address) } });
      await assertHeld(world, node.hash, name);
      await assertReleased(c, tx, usedNumber(c, { named: true }), 'a transaction that used the number');
    });
  });

  test(`${write} stays held beside another transaction the wallet signed in the same form, and ends by its own blocks`, async (t) => {
    for (const [form, prefix] of [['over the hash', BARE], ['over the chain id and the hash', PREFIXED]]) {
      const { c, tx, node } = await retained(t, write, { held: prefix });
      await assertReleased(c, tx, node, form);
      assert.deepEqual(node.requests.slice(0, 4), ['identity', 'status own', 'network', 'head'], form);
    }
  });

  test(`${write} stays held beside an approved payment the wallet signed at its number, kept or not, and ends by its own blocks`, async (t) => {
    for (const held of [BARE, PREFIXED]) for (const kept of [false, true]) {
      const world = await retained(t, write, { held }), { node } = world;
      node.content = inOrder(APPROVED_ORDER, { ...node.content, reference_block: 5 });
      await assertEndsByItsOwnBlocks(world, kept, `held '${held}', kept ${kept}`);
    }
  });

  test(`${write} stays held beside a retained transaction signed for its block, and ends by its own blocks`, async (t) => {
    for (const held of [BARE, PREFIXED]) for (const other of [BARE, PREFIXED]) {
      const world = await retained(t, write, { held, other }), { c, tx, node } = world, name = `held '${held}', other '${other}'`;
      node.serve = (answer) => ({ ...answer, signature: null });
      await assertHeld(world, node.hash, `${name}, without the own row`);
      await keepOwn(world, node.signed());
      await assertReleased(c, tx, node, name);
    }
  });

  // The form of the other transaction's signature follows from the activation height and its own block, BLOCK.
  const PROVEN_FORM = {
    'the signature domain is not active': [INACTIVE, BARE],
    'its block is the last before the activation height': [activeFrom(BLOCK + 1), BARE],
    'its block is the activation height': [activeFrom(BLOCK), PREFIXED],
    'its block is the last of the activation window': [activeFrom(BLOCK - 50), PREFIXED],
    'its block is the first after the activation window': [activeFrom(BLOCK - 51), PREFIXED],
  };
  test(`${write} stays held whether or not both signatures match the other transaction's block, and ends by its own blocks`, async (t) => {
    for (const [place, [network, proven]] of Object.entries(PROVEN_FORM)) for (const held of [BARE, PREFIXED]) {
      const world = await retained(t, write, { held, other: proven, network }), { c, tx, node } = world;
      await assertReleased(c, tx, node, `${place}, held '${held}'`);
    }
  });

  test(`${write} stays held beside a row of the other transaction under any binding and in another signature form`, async (t) => {
    const otherNetwork = (row) => ({ ...row, networkBinding: { ...row.networkBinding, network: 'TEST-other-network' } });
    const otherChain = (row) => ({ ...row, networkBinding: { ...row.networkBinding, chainIdentity: 'f'.repeat(64) } });
    for (const [place, [network, proven]] of Object.entries(PROVEN_FORM)) for (const held of [BARE, PREFIXED]) {
      const other = proven === BARE ? PREFIXED : BARE;
      const world = await retained(t, write, { held, other, network }), { node } = world, name = `${place}, held '${held}', other '${other}'`;
      await assertHeld(world, node.hash, name);
      for (const change of [otherNetwork, otherChain, withoutBinding]) {
        await keepOwn(world, node.signed(), change);
        await assertHeld(world, node.hash, `${name}, a row of another binding`);
      }
      await keepOwn(world, node.signed());
      await assertHeld(world, node.hash, `${name}, a row of the same binding`);
    }
  });

  test(`${write} stays held while the wallet keeps the other transaction under any binding, also when both are signed in the same form`, async (t) => {
    const bindings = { 'another network': { network: 'TEST-other-network' }, 'another chain': { chainIdentity: 'f'.repeat(64) }, 'no binding': null };
    for (const held of [BARE, PREFIXED]) {
      const world = await retained(t, write, { held }), { c, tx, node } = world;
      for (const [name, change] of Object.entries(bindings)) {
        await keepOwn(world, node.signed(), (row) => (change ? { ...row, networkBinding: { ...row.networkBinding, ...change } } : withoutBinding(row)));
        await assertHeld(world, node.hash, `both over '${held}', a row of ${name}`);
      }
      await keepOwn(world, node.signed());
      await assertReleased(c, tx, node, `both over '${held}', a row of the same binding`);
    }
  });

  test(`${write} stays held while the wallet's own row of the other transaction has other bytes`, async (t) => {
    const world = await retained(t, write), { c, tx, node } = world, signed = node.signed();
    for (const change of [{ signedTransaction: { ...signed, content: { ...signed.content, amount: '3' } } }, { signedTransaction: { hash: signed.hash } }, { signedTransaction: null }]) {
      await keepOwn(world, signed, (row) => ({ ...row, ...change }));
      await assertHeld(world, node.hash, JSON.stringify(change).slice(0, 60));
    }
    await keepOwn(world, signed);
    await assertReleased(c, tx, node, 'the row holds the signed bytes');
  });

  test(`${write} signed for one chain id stays held when the other transaction is signed for another`, async (t) => {
    const world = await retained(t, write, { held: PREFIXED, other: domainPrefix(OTHER_CHAIN_ID) }), { c, tx, node, signHex } = world;
    // A further row of the wallet carries a signature for the other chain id.
    await keepOwn(world, signedTransaction(nativePaymentContent({ from: node.address, to: STRANGER, amount: '9', nonce: NUMBER - 1, timestamp: NOW }), signHex, domainPrefix(OTHER_CHAIN_ID)));
    for (const chainId of [CHAIN_ID, OTHER_CHAIN_ID]) {
      node.network = envelope(200, releaseNetworkInfo(true, chainId), null);
      await assertHeld(world, node.hash, `the node names ${chainId}`);
    }
    node.prefix = PREFIXED;
    await assertHeld(world, node.hash, 'the node names another chain id than the retained write was signed for');
    node.network = envelope(200, releaseNetworkInfo(true, CHAIN_ID), null);
    await assertReleased(c, tx, node, 'the same chain id');
  });

  test(`${write} signed for a chain id stays held whether or not the node names it, and ends by its own blocks`, async (t) => {
    const { chainId, ...unnamed } = releaseNetworkInfo(true, CHAIN_ID);
    const world = await retained(t, write, { held: PREFIXED }), { c, tx, node } = world, right = node.network;
    for (const response of [unnamed, { ...unnamed, chainId: String(chainId) }, { ...unnamed, chainId: null }, { ...unnamed, chainId: -1 }, { ...unnamed, chainId: 1.5 }, null]) {
      node.network = envelope(200, response, null);
      for (const prefix of [PREFIXED, BARE]) {
        node.prefix = prefix;
        await assertHeld(world, node.hash, `the node names ${response?.chainId}, the other over '${prefix}'`);
      }
    }
    node.prefix = PREFIXED;
    node.network = envelope(503, 'TEST-unavailable', null);
    await assertHeld(world, node.hash, 'the network information cannot be read');
    node.network = right;
    await assertReleased(c, tx, node, 'the node names the chain id');
  });

  test(`${write} stays held while the node's network information names no signature form`, async (t) => {
    const active = releaseNetworkInfo(true, CHAIN_ID), otherForks = { ...active.forks };
    delete otherForks.signatureDomain;
    const answers = { 'no form': { ...active, forks: otherForks }, 'no forks': { chainId: CHAIN_ID } };
    for (const [name, info] of Object.entries(answers)) for (const held of [BARE, PREFIXED]) {
      const world = await retained(t, write, { held }), { c, tx, node } = world;
      node.network = envelope(200, info, null);
      for (const other of [BARE, PREFIXED]) {
        node.prefix = other;
        await assertHeld(world, node.hash, `the node names ${name}, held '${held}', other '${other}'`);
      }
      node.network = activeFrom(0);
      if (held === BARE) {
        await assertHeld(world, node.hash, 'the node names the chain id and the held write covers the bare hash');
        node.network = activeFrom(BLOCK + 1);
        node.prefix = BARE;
      }
      await assertReleased(c, tx, node, `held '${held}', the node names the form again`);
    }
  });

  test(`${write} whose own signature does not verify stays held beside any other transaction, and ends by its own blocks`, async (t) => {
    const world = await retained(t, write, { signer: stranger.signHex }), { c, tx, node } = world;
    // Each other transaction is signed in the form of its own block, so only the retained write's own signature is wrong.
    for (const [prefix, network] of [[BARE, INACTIVE], [PREFIXED, activeFrom(0)]]) {
      Object.assign(node, { prefix, network });
      await assertHeld(world, node.hash, `the other over '${prefix}'`);
    }
    await keepOwn(world, node.signed());
    await assertReleased(c, tx, node, 'the wallet keeps the other one');
  });
}

test('a storage CREATE stays held beside a later storage CREATE of the wallet as a wallet signs it, and ends by its own blocks', async (t) => {
  for (const addressLast of [false, true]) {
    const { c, tx, node } = await retained(t, 'a storage CREATE', { held: PREFIXED }), create = structuredClone(tx.content);
    delete create.gcr_edits;
    const to = `stor-${'5'.repeat(40)}`;
    Object.assign(create.data[1], { programName: 'TEST-other', storageAddress: to, metadata: { logicalAddress: 'TEST-other' } });
    node.content = signedCreateContent({ ...create, to }, { referenceBlock: 5, addressLast });
    await assertReleased(c, tx, node, `the address last: ${addressLast}`);
  }
});

test('a storage CREATE stays held beside a payment evidence the wallet signed at its number, kept or not, and ends by its own blocks', async (t) => {
  for (const held of [BARE, PREFIXED]) for (const kept of [false, true]) {
    const world = await retained(t, 'a storage CREATE', { held }), { c, tx, node } = world, [{ networkBinding: { network, chainIdentity } }] = await rowsOf(c, tx);
    const create = structuredClone(tx.content), to = `stor-${'5'.repeat(40)}`;
    Object.assign(create.data[1], { programName: 'TEST-other', storageAddress: to, metadata: { logicalAddress: 'TEST-other' } });
    node.content = inOrder(EVIDENCE_ORDER, { ...signedCreateContent({ ...create, to }, { referenceBlock: 5 }), network, chainIdentity });
    await assertEndsByItsOwnBlocks(world, kept, `held '${held}', kept ${kept}`);
  }
});

test('a payment stays held beside one of another signing key, whoever signed that one, and ends by its own blocks', async (t) => {
  const refused = {
    'no signature of the wallet': (answer) => ({ ...answer, ed25519_signature: null }),
    'a signature by another wallet': (answer) => ({ ...answer, ed25519_signature: stranger.signHex(answer.hash) }),
    'a signature over another hash': (answer, signHex) => ({ ...answer, ed25519_signature: signHex('f'.repeat(64)) }),
    'the signature of the wallet in the place of the other key': ({ ed25519_signature: data, ...answer }) => ({ ...answer, signature: ed25519(data) }),
    'an ed25519 signature of the other key': (answer) => ({ ...answer, signature: ed25519(stranger.signHex(answer.hash)) }),
    'no signature of the other key': (answer) => ({ ...answer, signature: null }),
  };
  for (const held of [BARE, PREFIXED]) for (const [name, change] of Object.entries(refused)) await t.test(`${name}, held '${held}'`, async (t) => {
    const world = await retained(t, 'a payment', { held }), { c, tx, node, signHex } = world;
    node.content.from = stranger.address;
    node.serve = (answer) => change(answer, signHex);
    await assertHeld(world, node.hash, name);
    node.serve = (answer) => answer;
    await assertStaysHeld(t, world, 'the same call after the right answer');
    await assertReleased(c, tx, usedNumber(c, { named: true }), 'then a transaction of the wallet at the number');
  });
  for (const [held, other, network] of [[BARE, PREFIXED, activeFrom(BLOCK + 1)], [PREFIXED, BARE, activeFrom(BLOCK)]]) {
    const world = await retained(t, 'a payment', { held, other, network }), { node } = world;
    node.content.from = stranger.address;
    await keepOwn(world, node.signed());
    await assertHeld(world, node.hash, 'a kept row of another signing key');
  }
});

for (const write of Object.keys(WRITES)) {
  // `holds`: what the node shows holds the write also once its last block has passed. 'own' is about the write itself. 'other' leaves open
  // who used the number, and the write ends once the node shows a confirmed transaction at it.
  for (const [condition, change, holds] of [
    ['the named block omits the competing hash', ({ node }) => { node.block = block(BLOCK, []); }, 'other'],
    ['the competing transaction is pending', ({ node }) => { node.status = { state: 'pending' }; }, 'other'],
    ['the number edit names another account', ({ node }) => { node.content.gcr_edits.find(edit => edit.type === 'nonce').account = STRANGER; }, 'other'],
    ['the signed transaction names another number', ({ node }) => { node.content.nonce = NUMBER + 1; }, 'other'],
    ['the edit is missing', ({ node }) => { node.content.gcr_edits = []; }, 'other'],
    ['the account still has the preceding number', ({ node }) => { node.number = NUMBER - 1; }],
    ['the wallet transaction is pending', ({ node }) => { node.ownStatus = envelope(200, { state: 'pending' }, ''); }, 'own'],
    ['the block lists the wallet transaction too', ({ node, tx }) => {
      node.block = block(BLOCK, [tx.hash, node.hash]);
    }, 'own'],
    ['the block result awaits commitment', ({ node }) => {
      node.status = { state: 'included', blockNumber: BLOCK, checkedThroughBlock: BLOCK, resultCommittedInBlock: null };
    }, 'other'],
  ]) {
    test(`${write} stays held when ${condition}`, async t => {
      const world = await retained(t, write);
      change(world);
      if (!holds) return assertReleased(world.c, world.tx, world.node, condition);
      await assertHeld(world, world.node.hash, condition);
      for (const head of [LAST_RUN, PROVEN, PROVEN + 50]) {
        world.node.head = head;
        assert.equal((await prove(world.c, world.tx, world.node.hash)).disposition, 'pending', `${condition}: block ${head}`);
        for (const row of await rowsOf(world.c, world.tx)) assert.equal(row.stage, 'broadcast-accepted');
      }
      if (holds === 'other') await assertReleased(world.c, world.tx, usedNumber(world.c, { named: true }), `${condition}: then a confirmed transaction at the number`);
    });
  }
  test(`${write} excludes its own hash and stays held beside a retained signature of another account`, async t => {
    const world = await retained(t, write), before = await rowsOf(world.c, world.tx);
    await assert.rejects(prove(world.c, world.tx, world.tx.hash), { code: 'invalid_params' }, 'the same hash');
    assert.deepEqual(await rowsOf(world.c, world.tx), before);
    await keepOwn(world, { ...world.node.signed(), signature: ed25519(stranger.signHex(world.node.hash)) });
    await assertHeld(world, world.node.hash, 'a retained signature of another account');
  });
}


// As in Phase 0, only the retained write's own blocks end it. A held payment never reads the other transaction or the account number. The last
// proof of a CREATE asks the number once, and the status and body of the transaction that used it once.
const ABOUT_OTHER = { 'a storage CREATE': ['number', 'status other', 'body other'], 'a payment': [] };
const readsAboutOther = (node, expected, message) => assert.deepEqual(node.requests.filter((name) => ['status other', 'body other', 'number'].includes(name)), expected, message);
async function checkOther(c, tx, node, message) {
  if (tx.content.type === 'native') return assertHeld({ c, tx }, node.hash, message);
  return assertStorageReleased(c, tx, node, message);
}
// Proves the retained write finished by the other transaction, and held while the node shows that one with another receiver, another reference
// block or none. `kept`: the wallet keeps the other transaction itself.
async function assertFinishedOnlyByItself(world, kept, message) {
  const { c, tx, node } = world;
  if (kept) await keepOwn(world, node.signed());
  for (const change of [contentChange(() => ({ to: `0x${'6'.repeat(64)}` })), (answer) => ({ ...answer, attrs: { reference_block: 6 } }), (answer) => ({ ...answer, attrs: {} })]) {
    node.serve = change;
    await assertHeld(world, node.hash, message);
  }
  node.serve = (answer) => answer;
  await checkOther(c, tx, node, message);
}


for (const write of Object.keys(WRITES)) {
  test(`${write} stays held until the node shows the signed content and the signature of the other transaction`, async (t) => {
    for (const [name, change] of Object.entries(WRONG_ANSWERS)) await t.test(name, async (t) => {
      const world = await retained(t, write), { c, tx, node, signHex } = world, { hash } = node;
      node.serve = (answer) => change(answer, signHex);
      await assertHeld(world, hash, name);
      node.serve = (answer) => answer;
      await checkOther(c, tx, node, 'the same call after the right answer');
    });
  });

  test(`${write} stays held when the node shows another transaction with changed content`, async (t) => {
    for (const [name, { genuine, shown, signature }] of Object.entries(WRONG_TRANSACTIONS)) await t.test(name, async (t) => {
      const world = await retained(t, write), { c, tx, node } = world;
      Object.assign(node.content, genuine);
      node.serve = (answer) => ({ ...answer, ...signature?.(answer), content: { ...answer.content, ...shown(node.address) } });
      await assertHeld(world, node.hash, name);
      await checkOther(c, tx, usedNumber(c, { named: true }), 'a transaction that used the number');
    });
  });

  test(`${write} ${write === 'a payment' ? 'remains held despite' : 'is finished by'} another transaction the wallet signed in the same form`, async (t) => {
    for (const [form, prefix] of [['over the hash', BARE], ['over the chain id and the hash', PREFIXED]]) {
      const { c, tx, node } = await retained(t, write, { held: prefix });
      await checkOther(c, tx, node, form);
      assert.deepEqual(node.requests.slice(0, 5), ['identity', 'status own', 'network', 'head', ...(write === 'a payment' ? [] : ['identity'])], form);
    }
  });

  test(`${write} ${write === 'a payment' ? 'remains held despite' : 'is finished by'} an approved payment the wallet signed at its number, kept or not, and never by a changed answer about it`, async (t) => {
    for (const held of [BARE, PREFIXED]) for (const kept of [false, true]) {
      const world = await retained(t, write, { held }), { node } = world;
      node.content = inOrder(APPROVED_ORDER, { ...node.content, reference_block: 5 });
      await assertFinishedOnlyByItself(world, kept, `held '${held}', kept ${kept}`);
    }
  });

  test(`${write} ${write === 'a payment' ? 'remains held despite' : 'is finished by'} a transaction the wallet keeps itself, however that one is signed`, async (t) => {
    for (const held of [BARE, PREFIXED]) for (const other of [BARE, PREFIXED]) {
      const world = await retained(t, write, { held, other }), { c, tx, node } = world, name = `held '${held}', other '${other}'`;
      node.serve = (answer) => ({ ...answer, signature: null });
      await assertHeld(world, node.hash, `${name}, without the own row`);
      await keepOwn(world, node.signed());
      node.requests.length = 0;
      await checkOther(c, tx, node, name);
      assert.deepEqual(node.requests.slice(0, 4), ['identity', 'status own', 'network', 'head'], name);
      readsAboutOther(node, ABOUT_OTHER[write], name);
    }
  });

  // The form that proves the other transaction follows from the activation height and its own block, BLOCK.
  const PROVEN_FORM = {
    'the signature domain is not active': [INACTIVE, BARE],
    'its block is the last before the activation height': [activeFrom(BLOCK + 1), BARE],
    'its block is the activation height': [activeFrom(BLOCK), PREFIXED],
    'its block is the last of the activation window': [activeFrom(BLOCK - 50), PREFIXED],
    'its block is the first after the activation window': [activeFrom(BLOCK - 51), PREFIXED],
  };
  test(`${write} ${write === 'a payment' ? 'remains held even when' : 'is finished by signature proof only when'} both signatures match the other transaction's block`, async (t) => {
    for (const [place, [network, proven]] of Object.entries(PROVEN_FORM)) for (const held of [BARE, PREFIXED]) {
      const world = await retained(t, write, { held, other: proven, network }), { c, tx, node } = world;
      if (held !== proven) await assertHeld(world, node.hash, `${place}, held '${held}'`);
      else await checkOther(c, tx, node, `${place}, held '${held}'`);
    }
  });

  test(`${write} stays held when the other transaction is not signed in the form of its own block and the wallet does not keep it under the same binding`, async (t) => {
    const otherNetwork = (row) => ({ ...row, networkBinding: { ...row.networkBinding, network: 'TEST-other-network' } });
    const otherChain = (row) => ({ ...row, networkBinding: { ...row.networkBinding, chainIdentity: 'f'.repeat(64) } });
    for (const [place, [network, proven]] of Object.entries(PROVEN_FORM)) for (const held of [BARE, PREFIXED]) {
      const other = proven === BARE ? PREFIXED : BARE;
      const world = await retained(t, write, { held, other, network }), { c, tx, node } = world, name = `${place}, held '${held}', other '${other}'`;
      await assertHeld(world, node.hash, name);
      for (const change of [otherNetwork, otherChain, withoutBinding]) {
        await keepOwn(world, node.signed(), change);
        await assertHeld(world, node.hash, `${name}, a row of another binding`);
      }
      await keepOwn(world, node.signed());
      await checkOther(c, tx, node, `${name}, a row of the same binding`);
    }
  });

  test(`${write} stays held while the wallet keeps the other transaction under another binding, also when both are signed in the same form`, async (t) => {
    const bindings = { 'another network': { network: 'TEST-other-network' }, 'another chain': { chainIdentity: 'f'.repeat(64) }, 'no binding': null };
    for (const held of [BARE, PREFIXED]) {
      const world = await retained(t, write, { held }), { c, tx, node } = world;
      for (const [name, change] of Object.entries(bindings)) {
        await keepOwn(world, node.signed(), (row) => (change ? { ...row, networkBinding: { ...row.networkBinding, ...change } } : withoutBinding(row)));
        await assertHeld(world, node.hash, `both over '${held}', a row of ${name}`);
      }
      await keepOwn(world, node.signed());
      await checkOther(c, tx, node, `both over '${held}', a row of the same binding`);
    }
  });

  test(`${write} stays held while the wallet's own row of the other transaction has other bytes`, async (t) => {
    const world = await retained(t, write), { c, tx, node } = world, signed = node.signed();
    for (const change of [{ signedTransaction: { ...signed, content: { ...signed.content, amount: '3' } } }, { signedTransaction: { hash: signed.hash } }, { signedTransaction: null }]) {
      await keepOwn(world, signed, (row) => ({ ...row, ...change }));
      await assertHeld(world, node.hash, JSON.stringify(change).slice(0, 60));
    }
    await keepOwn(world, signed);
    await checkOther(c, tx, node, 'the row holds the signed bytes');
  });

  test(`${write} signed for one chain id stays held when the other transaction is signed for another`, async (t) => {
    const world = await retained(t, write, { held: PREFIXED, other: domainPrefix(OTHER_CHAIN_ID) }), { c, tx, node, signHex } = world;
    // A further row of the wallet carries a signature for the other chain id.
    await keepOwn(world, signedTransaction(nativePaymentContent({ from: node.address, to: STRANGER, amount: '9', nonce: NUMBER - 1, timestamp: NOW }), signHex, domainPrefix(OTHER_CHAIN_ID)));
    for (const chainId of [CHAIN_ID, OTHER_CHAIN_ID]) {
      node.network = envelope(200, releaseNetworkInfo(true, chainId), null);
      await assertHeld(world, node.hash, `the node names ${chainId}`);
    }
    node.prefix = PREFIXED;
    await assertHeld(world, node.hash, 'the node names another chain id than the retained write was signed for');
    node.network = envelope(200, releaseNetworkInfo(true, CHAIN_ID), null);
    await checkOther(c, tx, node, 'the same chain id');
  });

  test(`${write} signed for a chain id stays held until the node names it`, async (t) => {
    const { chainId, ...unnamed } = networkInfo(true, CHAIN_ID);
    const world = await retained(t, write, { held: PREFIXED }), { c, tx, node } = world, right = node.network;
    for (const response of [unnamed, { ...unnamed, chainId: String(chainId) }, { ...unnamed, chainId: null }, { ...unnamed, chainId: -1 }, { ...unnamed, chainId: 1.5 }, null]) {
      node.network = envelope(200, response, null);
      for (const prefix of [PREFIXED, BARE]) {
        node.prefix = prefix;
        await assertHeld(world, node.hash, `the node names ${response?.chainId}, the other over '${prefix}'`);
      }
    }
    node.prefix = PREFIXED;
    node.network = envelope(503, 'TEST-unavailable', null);
    await assertHeld(world, node.hash, 'the network information cannot be read', 'upstream_unavailable');
    node.network = right;
    await checkOther(c, tx, node, 'the node names the chain id');
  });

  test(`${write} stays held while the node's network information names no signature form`, async (t) => {
    const active = networkInfo(true, CHAIN_ID), otherForks = { ...active.forks };
    delete otherForks.signatureDomain;
    const answers = { 'no form': { ...active, forks: otherForks }, 'no forks': { chainId: CHAIN_ID } };
    for (const [name, info] of Object.entries(answers)) for (const held of [BARE, PREFIXED]) {
      const world = await retained(t, write, { held }), { c, tx, node } = world;
      node.network = envelope(200, info, null);
      for (const other of [BARE, PREFIXED]) {
        node.prefix = other;
        await assertHeld(world, node.hash, `the node names ${name}, held '${held}', other '${other}'`);
      }
      node.network = activeFrom(0);
      if (held === BARE) {
        await assertHeld(world, node.hash, 'the node names the chain id and the held write covers the bare hash');
        node.network = activeFrom(BLOCK + 1);
        node.prefix = BARE;
      }
      await checkOther(c, tx, node, `held '${held}', the node names the form again`);
    }
  });

  test(`${write} whose own signature does not verify is finished only by a transaction the wallet keeps`, async (t) => {
    const world = await retained(t, write), { c, tx, node } = world;
    tx.signature = ed25519(stranger.signHex(tx.hash));
    await c.world.retain(tx, 'broadcast-accepted', write === 'a payment' ? { tries: null } : {});
    // Each other transaction is signed in the form of its own block, so only the retained write's own signature is wrong.
    for (const [prefix, network] of [[BARE, INACTIVE], [PREFIXED, activeFrom(0)]]) {
      Object.assign(node, { prefix, network });
      await assertHeld(world, node.hash, `the other over '${prefix}'`);
    }
    await keepOwn(world, node.signed());
    await checkOther(c, tx, node, 'the wallet keeps the other one');
  });
}

test('a storage CREATE is finished by a later storage CREATE of the wallet as a wallet signs it', async (t) => {
  for (const addressLast of [false, true]) {
    const { c, tx, node } = await retained(t, 'a storage CREATE', { held: PREFIXED }), create = structuredClone(tx.content);
    delete create.gcr_edits;
    const to = `stor-${'5'.repeat(40)}`;
    Object.assign(create.data[1], { programName: 'TEST-other', storageAddress: to, metadata: { logicalAddress: 'TEST-other' } });
    node.content = signedCreateContent({ ...create, to }, { referenceBlock: 5, addressLast });
    await checkOther(c, tx, node, `the address last: ${addressLast}`);
  }
});

test('a storage CREATE is finished by a payment evidence the wallet signed at its number, kept or not, and never by a changed answer about it', async (t) => {
  for (const held of [BARE, PREFIXED]) for (const kept of [false, true]) {
    const world = await retained(t, 'a storage CREATE', { held }), { c, tx, node } = world, [{ networkBinding: { network, chainIdentity } }] = await rowsOf(c, tx);
    const create = structuredClone(tx.content), to = `stor-${'5'.repeat(40)}`;
    Object.assign(create.data[1], { programName: 'TEST-other', storageAddress: to, metadata: { logicalAddress: 'TEST-other' } });
    node.content = inOrder(EVIDENCE_ORDER, { ...signedCreateContent({ ...create, to }, { referenceBlock: 5 }), network, chainIdentity });
    await assertFinishedOnlyByItself(world, kept, `held '${held}', kept ${kept}`);
  }
});

test('a payment remains held even when another signing key has a signature of the wallet itself', async (t) => {
  const refused = {
    'no signature of the wallet': (answer) => ({ ...answer, ed25519_signature: null }),
    'a signature by another wallet': (answer) => ({ ...answer, ed25519_signature: stranger.signHex(answer.hash) }),
    'a signature over another hash': (answer, signHex) => ({ ...answer, ed25519_signature: signHex('f'.repeat(64)) }),
    'the signature of the wallet in the place of the other key': ({ ed25519_signature: data, ...answer }) => ({ ...answer, signature: ed25519(data) }),
    'an ed25519 signature of the other key': (answer) => ({ ...answer, signature: ed25519(stranger.signHex(answer.hash)) }),
    'no signature of the other key': (answer) => ({ ...answer, signature: null }),
  };
  for (const held of [BARE, PREFIXED]) for (const [name, change] of Object.entries(refused)) await t.test(`${name}, held '${held}'`, async (t) => {
    const world = await retained(t, 'a payment', { held }), { c, tx, node, signHex } = world;
    node.content.from = stranger.address;
    node.serve = (answer) => change(answer, signHex);
    await assertHeld(world, node.hash, name);
    node.serve = (answer) => answer;
    await checkOther(c, tx, node, 'the same call after the right answer');
    readsAboutOther(node, [], 'a competing payment requires no reads');
  });
  for (const [held, other, network] of [[BARE, PREFIXED, activeFrom(BLOCK + 1)], [PREFIXED, BARE, activeFrom(BLOCK)]]) {
    const world = await retained(t, 'a payment', { held, other, network }), { node } = world;
    node.content.from = stranger.address;
    await keepOwn(world, node.signed());
    await assertHeld(world, node.hash, 'a kept row does not replace the form of its block for another signing key');
  }
});
