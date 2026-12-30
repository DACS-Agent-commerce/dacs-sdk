// The steps of a buyer program that is closed and opened again before its payment: the real wallet session over the same database and
// wallet journal, a second process that holds the journal, and edits of the saved purchase between two programs.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { contentHash } from '@kynesyslabs/dacs';
import { createProtocolPurchases } from '../../packages/dacs-client/src/index.mjs';
import { attempts } from '../../packages/dacs-seller/test/helpers/payment-expiry-world.mjs';
import { NOW, completedWorld, openCompletedBuyerWorld, payCompletedPurchase, savedOperation, sellerAuthorityOf, sellerRequestsOf, sellerRoutesOf, signAsBuyer, submitCompletedAgreement, textSignaturesOf } from './client-purchase.mjs';

const RECHECKS = 8;
const connectionOf = (world) => sellerAuthorityOf(world).binding.local.connectionId;
export const requestOf = ({ operationId, token }) => ({ operationId, token });
export const snapshotOf = (world, purchase) => savedOperation(world, purchase.operationId).state.protocol.sessionBegin.approvalSnapshot;
/** The Agreement writes and the payments on the chain. */
export const writesOf = (node) => {
  const { creates, payments } = node.snapshot();
  return { agreements: creates.filter(({ artifactKind }) => artifactKind === 'Agreement').length, payments: payments.length };
};

/**
 * What `world` asked since it opened, `{ signatures, routes }`: the wallet's signatures (texts and transactions together) and the seller
 * routes, and what the chain has from the buyer and the seller, `{ sends, seller }`: the buyer's transactions and the kinds the seller wrote.
 */
export function askedOf(world, { node, setupBroadcasts = 0 }, { address }) {
  const broadcasts = node.broadcasts.slice(setupBroadcasts);
  return { signatures: textSignaturesOf(world) + world.approver.seen.length, routes: sellerRoutesOf(sellerRequestsOf(world)),
    sends: broadcasts.filter((tx) => tx.content.from === address).length,
    seller: broadcasts.filter((tx) => tx.content.from !== address).map((tx) => tx.content.data?.[1]?.metadata?.artifactKind ?? tx.content.type).sort() };
}

/**
 * A completed world whose seller requests pass the client's checks right before their first byte, as in every program opened here.
 * `options` are the world's, kept for each later program over its files.
 */
export const firstProgram = async (t, options = {}) => {
  let time = NOW;
  const clock = options.clock ?? { now: () => time };
  const setClock = (next) => { time = Math.max(time, next); };
  return { ...await completedWorld(t, { guardedSeller: true, clock, ...options }), options, clock, setClock };
};

const broadcastOf = (row) => { const call = row.body?.params?.[0]; return call?.extra === 'broadcastTx' ? call.data.response.data.transaction : null; };

/** Holds the inclusion of each write from now on; the returned function lets the node show them again. */
export function holdInclusions(node) {
  const held = [];
  node.reply = async (row) => { const tx = broadcastOf(row); if (tx) { held.push(tx.hash); node.holdInclusion(tx.hash); } return undefined; };
  return () => { node.reply = null; held.forEach((hash) => node.releaseInclusion(hash)); };
}

/** From now on the seller of `fixture` gets every request while each answer on `route` is lost to the buyer, until `stop()`. `count` counts them. */
export function loseAnswers(fixture, route) {
  const { fetchAsHost } = fixture, lost = { count: 0, stop: () => { fixture.fetchAsHost = fetchAsHost; } };
  fixture.fetchAsHost = (options) => async (url, init) => {
    const answer = await fetchAsHost(options)(url, init);
    if (sellerRoutesOf([{ url, init }])[0] !== route) return answer;
    lost.count++;
    throw new TypeError('TEST the answer was lost');
  };
  return lost;
}

const clocks = new WeakMap();
/** Opens a program over the files of `setup`; `changes` replace the world's options. It closes when the test ends. */
export async function openProgram(t, { node, fixture, paths, options, clock, setClock, started }, changes = {}) {
  let time = clock ? clock.now() : NOW;
  const now = clock ? () => clock.now() : () => time;
  const world = await openCompletedBuyerWorld({ ...paths, fixture, now, node, guardedSeller: true, ...options, ...changes });
  const seller = started && { dataDirectory: started.dataDirectory, listing: started.seller.listing };
  clocks.set(world, { advance: setClock ?? ((next) => { time = Math.max(time, next); }), seller });
  t.after(() => world.close());
  return world;
}

/** Moves `world`'s clock forward past a saved `deliveredPending.retryAt` before the next recheck. */
export function advancePastRetry(world, purchase) {
  const pending = savedOperation(world, purchase.operationId).state.protocol.deliveredPending;
  if (pending) clocks.get(world)?.advance(pending.retryAt);
}

/** Closes `world` and opens the same database and wallet journal again, with a new wallet session. */
export async function restart(t, setup, world, changes) {
  const before = connectionOf(world);
  await world.close();
  const next = await openProgram(t, setup, changes);
  assert.notEqual(connectionOf(next), before, 'the reopened wallet session has a new connection');
  return next;
}

/** The steps from the begin proof to the planned Agreement; each takes the program and the purchase, and keeps on it what the buyer signs next. */
export const STEPS = Object.freeze({
  'begin proof asked': async (world, p) => { p.begin = (await world.service.agreementBeginRequest({ ...requestOf(p), address: p.address })).message; },
  'seller session begun': (world, p) => world.service.agreementBeginAccept({ ...requestOf(p), buyerProofSignature: signAsBuyer(world, p.begin) }),
  'identity read': async (world, p) => { p.delegation = (await world.service.agreementIdentity({ ...requestOf(p), address: p.address })).delegation.message; },
  'delegation signed': async (world, p) => { p.presentation = (await world.service.agreementDelegation({ ...requestOf(p), delegationSignature: signAsBuyer(world, p.delegation) })).message; },
  'identity signed': (world, p) => world.service.agreementIdentityAccept({ ...requestOf(p), presentationSignature: signAsBuyer(world, p.presentation) }),
  'context accepted': (world, p) => world.service.agreementContextAccept(requestOf(p)),
  'Agreement planned': async (world, p) => {
    p.planned = await world.service.agreementPlan({ ...requestOf(p), signature: signAsBuyer(world, p.presentation) });
    p.agreementHash = p.planned.operation.state.protocol.planned.plan.agreementHash;
  },
});
const STEP_NAMES = Object.keys(STEPS);

/** Runs the steps after `from` (all without it) up to and with `to` (the last by default). */
export async function run(world, purchase, { from, to = STEP_NAMES.at(-1) } = {}) {
  for (const name of STEP_NAMES.slice(from === undefined ? 0 : STEP_NAMES.indexOf(from) + 1, STEP_NAMES.indexOf(to) + 1)) await STEPS[name](world, purchase);
}

/** Goes on with a signed Agreement, with no new signature, until the purchase waits for its payment approval. */
export async function finishAgreement(world, purchase) {
  for (let i = 0; i < RECHECKS && savedOperation(world, purchase.operationId).status === 'agreement_pending'; i++) await world.service.protocolRecheck(requestOf(purchase));
}

/**
 * Pays `purchase` once, rechecks it until its Deliverable is verified, and compares the writes on the chain with one Agreement and one
 * payment. With `approved` its approval is signed already. `beforeCheck(protocol)` runs before each recheck with the saved protocol state.
 */
export async function payAndFinish(world, purchase, node, { approved = false, beforeCheck = () => {} } = {}) {
  const { status, state } = savedOperation(world, purchase.operationId);
  assert.equal(status, approved ? 'approved' : 'awaiting_approval', JSON.stringify(state.protocol.attempts.slice(-3)));
  const { sent } = await payCompletedPurchase(world, purchase, { approved });
  let { operation } = await world.service.reportWalletResult({ ...requestOf(purchase), txHash: sent.data.hash });
  for (let i = 0; i < RECHECKS && operation.state.protocol.stage !== 'delivery-ready'; i++) {
    beforeCheck(savedOperation(world, purchase.operationId).state.protocol);
    ({ operation } = await world.service.protocolRecheck(requestOf(purchase)));
  }
  assert.deepEqual([operation.status, operation.state.protocol.stage], ['settled_verified', 'delivery-ready']);
  assert.deepEqual(writesOf(node), { agreements: 1, payments: 1 });
}

/** Completes `purchase` from the step after `from`. */
export async function complete(world, purchase, node, from) {
  await run(world, purchase, { from });
  await submitCompletedAgreement(world, purchase);
  await payAndFinish(world, purchase, node);
}

/** Rewrites the saved purchase row: `edit({ terms, state, row })` changes its parsed terms and state and its other columns. Returns a function that puts the row back. */
export function editSaved({ paths }, { operationId }, edit) {
  const db = new DatabaseSync(paths.dbPath);
  const write = (row) => db.prepare('UPDATE operations SET terms = ?, terms_hash = ?, state = ?, expires_at = ? WHERE id = ?').run(row.terms, row.terms_hash, row.state, row.expires_at, operationId);
  try {
    const saved = db.prepare('SELECT terms, terms_hash, state, expires_at FROM operations WHERE id = ?').get(operationId);
    const row = { ...saved }, terms = JSON.parse(row.terms), state = JSON.parse(row.state);
    edit({ terms, state, snapshot: state.protocol.sessionBegin.approvalSnapshot, row });
    write({ ...row, terms: JSON.stringify(terms), state: JSON.stringify(state) });
    return ({ termsOnly = false } = {}) => {
      const again = new DatabaseSync(paths.dbPath);
      try {
        if (termsOnly) again.prepare('UPDATE operations SET terms = ?, terms_hash = ? WHERE id = ?').run(saved.terms, saved.terms_hash, operationId);
        else again.prepare('UPDATE operations SET terms = ?, terms_hash = ?, state = ?, expires_at = ? WHERE id = ?').run(saved.terms, saved.terms_hash, saved.state, saved.expires_at, operationId);
      } finally { again.close(); }
    };
  } finally { db.close(); }
}

const JOURNAL = new URL('../../packages/dacs-client/src/wallet/durable-journal.mjs', import.meta.url).href;
const IDENTITY = new URL('../../packages/dacs-client/src/wallet/journal-identity.mjs', import.meta.url).href;
const HOLDER_ENTRY = `import { openDurableWalletJournal } from ${JSON.stringify(JOURNAL)};
import { journalHolders } from ${JSON.stringify(IDENTITY)};
const journal = openDurableWalletJournal({ path: process.argv[1], mode: 'open' });
console.log(JSON.stringify(journalHolders.get(journal).holder));
setInterval(() => {}, 1000);`;

/** A second process that opened the wallet journal of `setup` and keeps it open: `{ holder, kill() }`, its handle as a purchase saves it, on the test's clock. */
export async function journalProcess(t, { paths }) {
  const child = spawn(process.execPath, ['--input-type=module', '--eval', HOLDER_ENTRY, paths.journalPath], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = new Promise((resolve) => child.once('close', resolve));
  const kill = () => { child.kill('SIGKILL'); return exited; };
  t.after(kill);
  const line = await Promise.race([new Promise((resolve) => createInterface({ input: child.stdout }).once('line', resolve)), exited.then(() => null)]);
  assert.ok(line, 'the second process opened the journal');
  return { holder: { ...JSON.parse(line), acquiredAt: new Date(NOW).toISOString() }, kill };
}

/** Saves `purchase` as held by a program of another process that ran before the machine started again: nothing here can prove its end. Returns `editSaved`'s function. */
export async function heldBeforeReboot(t, setup, purchase) {
  const { holder, kill } = await journalProcess(t, setup), instance = holder.instance.replace(/\.[0-9a-f-]{36}\./, '.00000000-0000-4000-8000-000000000000.');
  assert.notEqual(instance, holder.instance);
  await kill();
  return editSaved(setup, purchase, ({ snapshot }) => { snapshot.holder = { ...holder, instance }; });
}

export const OTHER_HASH = 'f'.repeat(64);

/** An `editSaved` edit that changes saved terms the way a consistent row has them: with their own hash. */
export const editTerms = (change) => ({ terms, row }) => { change(terms); row.terms_hash = contentHash(terms); };

/** For each fee limit of a host, the protocol service options that raise it by one. */
export const FEE_LIMITS = Object.freeze({
  'write fee': (options) => ({ feeCeilingOs: String(BigInt(options.feeCeilingOs) + 1n) }),
  'receipt fees': ({ receiptFeeCeilings }) => ({ receiptFeeCeilings: { ...receiptFeeCeilings, payFeeCeilingOs: String(BigInt(receiptFeeCeilings.payFeeCeilingOs) + 1n) } }),
  'mandate cap': ({ buyerMandateCapOs }) => ({ buyerMandateCapOs: String(BigInt(buyerMandateCapOs) + 1n) }),
});

/** Sends this process's own fetch for `endpoint` to the shared node, so a program reads the same chain at another address. */
export function serveAt(t, node, endpoint) {
  t.mock.method(globalThis, 'fetch', (url, init) => {
    if (!String(url).startsWith(endpoint)) throw new TypeError('TEST fetch outside the fixture node');
    return node.fetch(node.endpoint + String(url).slice(endpoint.length), init);
  });
}

// What may differ when a program opens again: an edit of the saved purchase, or other options for the program.
const oneMore = (value) => String(BigInt(value) + 1n), ANOTHER_NODE = 'https://another-node.example.invalid/';
export const CHANGED_VALUES = Object.freeze({
  amount: { edit: editTerms((terms) => { terms.price.amountOs = oneMore(terms.price.amountOs); }) },
  payee: { edit: editTerms((terms) => { terms.seller.payee = `0x${OTHER_HASH}`; }) },
  network: { edit: editTerms((terms) => { terms.domain.chainIdentity = OTHER_HASH; }) },
  'network node': { options: () => ({ buyerRpcEndpoint: ANOTHER_NODE }) },
  'transport authority': { options: () => ({ transportAuthority: 'TEST-another-buyer-owner' }) },
  'wallet journal': { options: ({ paths }) => ({ journalPath: `${paths.directory}/another.sqlite` }) },
  ...Object.fromEntries(Object.entries(FEE_LIMITS).map(([name, change]) => [name, { options: () => ({ protocolFor: (options) => createProtocolPurchases({ ...options, ...change(options) }) }) }])),
});

/** Opens a program over the closed files of `setup` in which the approved value `name` alone differs. Resolves `{ world, restore }`: `restore`, when the saved purchase was edited, puts it back. */
export async function changedProgram(t, setup, purchase, name) {
  const { edit, options } = CHANGED_VALUES[name], restore = edit && editSaved(setup, purchase, edit);
  if (name === 'network node') serveAt(t, setup.node, ANOTHER_NODE);
  try { return { world: await openProgram(t, setup, options?.(setup)), restore }; }
  catch (error) { restore?.(); throw error; }
}

/** `setup` over its own copy, in the directory `name`, of its closed files. */
export function copyFiles(setup, name) {
  const { directory, ...files } = setup.paths, copy = join(directory, name.replaceAll(' ', '-')), paths = { directory: copy };
  mkdirSync(copy, { mode: 0o700 });
  for (const [key, path] of Object.entries(files)) {
    paths[key] = join(copy, path.slice(directory.length + 1));
    if (existsSync(path)) copyFileSync(path, paths[key]);
  }
  return { ...setup, paths };
}

/**
 * For each approved value, opens a program over the closed files of `setup` in which that value alone differs and has it `refuses` the
 * next step of `purchase`, as `expected[name] ?? expected.other` says. Every edit is taken back.
 */
export async function refusesEachChange(t, setup, purchase, expected, step) {
  for (const name of Object.keys(CHANGED_VALUES)) {
    await t.test(`refused: another ${name}`, async (t) => {
      // The saved network must match the profile at startup. Also check the next step if the network changes after opening.
      if (name === 'network') await assert.rejects(changedProgram(t, setup, purchase, name), { code: 'previous_purchase_open' });
      const { world, restore } = name === 'network'
        ? { world: await openProgram(t, setup), restore: editSaved(setup, purchase, CHANGED_VALUES.network.edit) }
        : await changedProgram(t, setup, purchase, name);
      try { await refuses(world, setup, purchase, expected[name] ?? expected.other, step); } finally { await world.close(); restore?.(); }
    });
  }
}

const recheck = (world, purchase) => world.service.protocolRecheck(requestOf(purchase));

/**
 * Takes the next `step(world, purchase)` of `purchase`, a recheck by default, and throws unless it is refused as `expected` says (the thrown
 * code, or the reason it saved), with no signature, no send, no seller request and the saved approval unchanged.
 */
export async function refuses(world, setup, purchase, expected, step = recheck) {
  const approval = snapshotOf(world, purchase), { sends, seller } = askedOf(world, setup, purchase);
  const refusal = await step(world, purchase).then(({ operation }) => operation.state.protocol.attempts.at(-1).reason, ({ code }) => code);
  assert.match(String(refusal), expected);
  assert.deepEqual(askedOf(world, setup, purchase), { signatures: 0, routes: [], sends, seller });
  assert.deepEqual(snapshotOf(world, purchase), approval, 'the saved approval is unchanged');
}
