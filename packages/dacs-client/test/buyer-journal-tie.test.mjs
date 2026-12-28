// `tieBuyerJournal`: what a host that builds its own buyer sessions may tie to its durable wallet journal, what is refused with a code of
// its own and nothing registered, and what letting go ends. The connection owners, journals, bindings and tokens are real ones.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bindTp1Profile, TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { api, finalization, mnemonicBytes, scriptedNode, setPurchaseAdmission, T0 } from './helpers/tp1-node-fixture.mjs';

// Loaded after the admission hook, so everything under test sees the admission double.
const { createAuthorityReader } = await import('../src/wallet/authority-reader.mjs');
const { openDurableWalletJournal } = await import('../src/wallet/durable-journal.mjs');
const { boundJournalId } = await import('../src/wallet/journal-identity.mjs');
const { buildNativeTransferPayload } = await import('../src/dacs/wallet-transactions.mjs');

const claimOf = (digit) => `did:demos:agent:${digit.repeat(64)}`;
const BUYER = claimOf('1'), OTHER = claimOf('2');
const SOURCES = { listings: { isRegistered: () => false }, purchases: { findByJobId: () => null }, participantImplementations: { entriesFor: () => [] } };

/** A host's own parts: `owner()`, `journal(name)` and `session(owner, claim)`, a binding of the client's reader for `claim()` with its token. */
function host(t) {
  setPurchaseAdmission('testnet-tp1');
  const node = scriptedNode(), directory = mkdtempSync(join(tmpdir(), 'buyer-journal-tie-'));
  t.after(() => { setPurchaseAdmission('held'); rmSync(directory, { recursive: true, force: true }); });
  const owner = () => {
    const opened = api.createNodeTransportOwner({ endpoint: 'https://rpc.example.invalid/', transportAuthority: 'TEST-host', fetchImpl: node.fetch });
    t.after(() => opened.close());
    return opened;
  };
  const journal = (name) => {
    const opened = openDurableWalletJournal({ path: join(directory, name), mode: 'create' });
    t.after(() => opened.close());
    return opened;
  };
  const session = async (over, claim, readerOf = (reader) => reader) => {
    const authorityCapability = api.createNodeAuthorityCapability({ owner: over, claim });
    const binding = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local: over.currentLocal(),
      readAuthority: readerOf(createAuthorityReader({ authority: authorityCapability, identityRecord: TP1_APPROVED_IDENTITY_RECORD, claim, ...SOURCES })) });
    return { owner: over, binding, authority: await api.admitTp1Authority({ binding, currentLocal: over.currentLocal }) };
  };
  return { node, owner, journal, session };
}

/** The Node wallet session over a host's own owner and journal: its parts as a tie takes them, and `send()`, a transfer whose answer is lost. */
async function nodeSession(t, { node, session }, owner, journal) {
  const composed = await api.composeNodeWalletSession({ owner, journal, key: mnemonicBytes(), approve: async () => true, clock: { now: () => T0 }, ...finalization,
    identityRecord: TP1_APPROVED_IDENTITY_RECORD, ...SOURCES });
  t.after(() => composed.close());
  const { address } = composed.wallet.getPublicAccount(), buyer = `did:demos:agent:${address.slice(2)}`, { binding } = composed;
  const send = () => { node.mode = 'drop'; return composed.wallet.request({ method: 'sendTransaction', params: [buildNativeTransferPayload({ from: address, to: `0x${'2'.repeat(64)}`, amountOs: '2500000000', nonce: 1, timestamp: T0, encoding: 'os-string' })] }); };
  return { send, input: { owner, binding, journal, buyer, authority: await api.admitTp1Authority({ binding, currentLocal: owner.currentLocal }) },
    own: async () => ({ ...await session(owner, () => buyer), journal, buyer }) };
}

/** One host session for `BUYER` with everything a tie takes. */
async function ready(t) {
  const parts = host(t), owner = parts.owner(), journal = parts.journal('wallet.sqlite');
  return { ...parts, input: { ...await parts.session(owner, () => BUYER), journal, buyer: BUYER } };
}

const tiedTo = ({ binding, journal, buyer }) => boundJournalId(binding, journal, buyer);

/** Asserts that `input` is refused with `code` and that its binding, journal and buyer are not tied by it. */
function refused(input, code, message = code) {
  assert.throws(() => api.tieBuyerJournal(input), (error) => { assert.equal(error.code, code, `${message}: ${error.stack}`); return true; }, message);
  if (input?.binding && typeof input.binding === 'object') assert.equal(tiedTo(input), null, `${message}: nothing is registered`);
}

test('a tie names the journal for exactly its binding, journal and buyer, and its handle can only let go', async (t) => {
  const { input, journal } = await ready(t);
  assert.equal(tiedTo(input), null);
  const tie = api.tieBuyerJournal(input);
  assert.deepEqual([Object.isFrozen(tie), Object.keys(tie)], [true, ['release']]);
  assert.equal(tiedTo(input), input.journal.journalId);
  assert.equal(tiedTo({ ...input, buyer: OTHER }), null);
  assert.equal(tiedTo({ ...input, journal: journal('another.sqlite') }), null);
  assert.equal(tie.release(), undefined);
  assert.equal(tiedTo(input), null);
});

test('an owner that createNodeTransportOwner did not return is refused, also a copy of a live one', async (t) => {
  const { input } = await ready(t), { owner } = input;
  for (const [name, value] of Object.entries({ copy: { ...owner }, derived: Object.create(owner), proxy: new Proxy(owner, {}), 'stand-in': { currentLocal: owner.currentLocal }, none: undefined, null: null })) {
    refused({ ...input, owner: value }, 'buyer_tie_owner_unknown', name);
  }
  assert.throws(() => api.tieBuyerJournal(), { code: 'buyer_tie_owner_unknown' });
  api.tieBuyerJournal(input);
});

test('a closed owner is refused', async (t) => {
  const { input } = await ready(t);
  await input.owner.close();
  refused(input, 'buyer_tie_owner_closed');
});

test('a journal that openDurableWalletJournal did not return is refused, also a copy of an open one', async (t) => {
  const { input } = await ready(t), { journal } = input;
  for (const [name, value] of Object.entries({ copy: { ...journal }, derived: Object.create(journal), 'stand-in': { journalId: journal.journalId }, none: undefined })) {
    refused({ ...input, journal: value }, 'buyer_tie_journal_unknown', name);
  }
  api.tieBuyerJournal(input);
});

test('a closed journal is refused', async (t) => {
  const { input } = await ready(t);
  input.journal.close();
  refused(input, 'buyer_tie_journal_closed');
});

test('a binding without its own authority token is refused', async (t) => {
  const { input, session } = await ready(t), other = await session(input.owner, () => BUYER);
  const values = { 'a label': { authority: input.authority.label }, 'a copied token': { authority: { ...input.authority } }, 'no token': { authority: undefined },
    "another binding's token": { authority: other.authority }, 'a copied binding': { binding: structuredClone(input.binding) } };
  for (const [name, change] of Object.entries(values)) refused({ ...input, ...change }, 'buyer_tie_binding_unadmitted', name);
  assert.throws(() => api.tieBuyerJournal({ ...input, binding: undefined }), { code: 'buyer_tie_binding_unadmitted' });
  api.tieBuyerJournal(input);
});

test('a binding of another connection is refused', async (t) => {
  const { input, owner } = await ready(t);
  refused({ ...input, owner: owner() }, 'buyer_tie_connection_mismatch');
  api.tieBuyerJournal(input);
});

test('a binding that is tied is refused, whoever tied it, and stays tied as it was', async (t) => {
  const { input, ...parts } = await ready(t), another = parts.journal('another.sqlite');
  api.tieBuyerJournal(input);
  const byNode = (await nodeSession(t, parts, input.owner, input.journal)).input;
  for (const [name, tied] of Object.entries({ host: input, 'Node wallet session': byNode })) {
    for (const journal of [input.journal, another]) assert.throws(() => api.tieBuyerJournal({ ...tied, journal }), { code: 'buyer_tie_binding_tied' }, name);
    assert.equal(tiedTo(tied), input.journal.journalId, name);
  }
});

test('another buyer than the one the binding was admitted for is refused', async (t) => {
  const { input, session } = await ready(t);
  for (const buyer of [OTHER, `${BUYER}0`, BUYER.toUpperCase(), '', null, undefined, { toString: () => BUYER }]) refused({ ...input, buyer }, 'buyer_tie_buyer_mismatch', String(buyer));
  const nobody = await session(input.owner, () => null);
  refused({ ...input, ...nobody }, 'buyer_tie_buyer_mismatch', 'a binding admitted for no wallet');
  api.tieBuyerJournal(input);
});

test('the buyer is the one named when the binding was admitted, also when the binding was made before a wallet was known', async (t) => {
  const parts = host(t), owner = parts.owner(), journal = parts.journal('wallet.sqlite');
  let attached = null;
  const { binding } = await parts.session(owner, () => attached);
  attached = BUYER;
  const input = { owner, binding, journal, buyer: BUYER, authority: await api.admitTp1Authority({ binding, currentLocal: owner.currentLocal }) };
  refused({ ...input, buyer: OTHER }, 'buyer_tie_buyer_mismatch');
  api.tieBuyerJournal(input);
  assert.equal(tiedTo(input), journal.journalId);
});

test('with a reader that names no claim any well-formed buyer claim is taken, and nothing else', async (t) => {
  const { input, session } = await ready(t), answers = new Map();
  // Answers each scope from its first reading, so the client's reader does not run while the binding is admitted.
  const own = await session(input.owner, () => BUYER, (reader) => async (scope) => {
    const key = JSON.stringify(scope);
    if (!answers.has(key)) answers.set(key, await reader(scope));
    return answers.get(key);
  });
  for (const buyer of [`${OTHER}0`, OTHER.toUpperCase(), OTHER.slice('did:demos:agent:'.length), '', null, undefined, { toString: () => OTHER }]) refused({ ...input, ...own, buyer }, 'buyer_tie_buyer_mismatch', String(buyer));
  api.tieBuyerJournal({ ...input, ...own, buyer: OTHER });
});

test('a second binding of a buyer is refused on one connection while the first is tied, and other buyers and connections are not', async (t) => {
  const { input, owner, session } = await ready(t), tie = api.tieBuyerJournal(input);
  const second = { ...input, ...await session(input.owner, () => BUYER) };
  refused(second, 'buyer_tie_buyer_tied');
  const neighbour = { ...input, ...await session(input.owner, () => OTHER), buyer: OTHER }, elsewhere = { ...input, ...await session(owner(), () => BUYER) };
  for (const other of [neighbour, elsewhere]) { api.tieBuyerJournal(other); assert.equal(tiedTo(other), input.journal.journalId); }
  tie.release();
  api.tieBuyerJournal(second);
  assert.deepEqual([input, second, neighbour, elsewhere].map(tiedTo), [null, ...Array(3).fill(input.journal.journalId)]);
});

test('only the handle of a tie ends it, and an earlier handle never ends a later tie', async (t) => {
  const { input } = await ready(t), first = api.tieBuyerJournal(input);
  first.release();
  const later = api.tieBuyerJournal(input);
  first.release();
  assert.equal(tiedTo(input), input.journal.journalId);
  ({ ...later }).release.call(null);
  assert.equal(tiedTo(input), null, 'the function of the handle itself lets go, however it is called');
});

test('letting go changes nothing in the wallet journal and leaves the Node wallet session tied', async (t) => {
  const parts = host(t), owner = parts.owner(), journal = parts.journal('wallet.sqlite'), node = await nodeSession(t, parts, owner, journal), input = await node.own();
  await node.send();
  const held = JSON.stringify(await journal.entries());
  assert.match(held, /devnet\/native-wallet\//, 'the wallet journal holds the send');
  const tie = api.tieBuyerJournal(input);
  assert.equal(JSON.stringify(await journal.entries()), held);
  tie.release();
  assert.equal(JSON.stringify(await journal.entries()), held);
  assert.deepEqual([tiedTo(input), tiedTo(node.input)], [null, journal.journalId]);
});
