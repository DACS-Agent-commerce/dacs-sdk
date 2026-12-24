// The steps of a buyer program that is closed and opened again before its payment: the real wallet session over the same database and
// wallet journal, a second process that holds the journal, and edits of the saved purchase between two programs.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { NOW, completedWorld, openCompletedBuyerWorld, payCompletedPurchase, savedOperation, sellerAuthorityOf, signAsBuyer, submitCompletedAgreement } from './client-purchase.mjs';

const RECHECKS = 8;
const connectionOf = (world) => sellerAuthorityOf(world).binding.local.connectionId;
export const requestOf = ({ operationId, token }) => ({ operationId, token });
export const snapshotOf = (world, purchase) => savedOperation(world, purchase.operationId).state.protocol.sessionBegin.approvalSnapshot;
/** The Agreement writes and the payments on the chain. */
export const writesOf = (node) => {
  const { creates, payments } = node.snapshot();
  return { agreements: creates.filter(({ artifactKind }) => artifactKind === 'Agreement').length, payments: payments.length };
};

/** A completed world whose seller requests pass the client's checks right before their first byte, as in every program opened here. */
export const firstProgram = (t) => completedWorld(t, { guardedSeller: true });

/** Opens a program over the files of `setup`; `changes` replace the world's options. It closes when the test ends. */
export async function openProgram(t, { node, fixture, paths }, changes = {}) {
  const world = await openCompletedBuyerWorld({ ...paths, fixture, now: () => NOW, node, guardedSeller: true, ...changes });
  t.after(() => world.close());
  return world;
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

/** Pays `purchase` once, rechecks it until its Deliverable is verified, and compares the writes on the chain with one Agreement and one payment. */
export async function payAndFinish(world, purchase, node) {
  const { status, state } = savedOperation(world, purchase.operationId);
  assert.equal(status, 'awaiting_approval', JSON.stringify(state.protocol.attempts.slice(-3)));
  const { sent } = await payCompletedPurchase(world, purchase);
  let { operation } = await world.service.reportWalletResult({ ...requestOf(purchase), txHash: sent.data.hash });
  for (let i = 0; i < RECHECKS && operation.state.protocol.stage !== 'delivery-ready'; i++) ({ operation } = await world.service.protocolRecheck(requestOf(purchase)));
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
    return () => { const again = new DatabaseSync(paths.dbPath); try { again.prepare('UPDATE operations SET terms = ?, terms_hash = ?, state = ?, expires_at = ? WHERE id = ?').run(saved.terms, saved.terms_hash, saved.state, saved.expires_at, operationId); } finally { again.close(); } };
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

/** Saves `purchase` as held by a program of another process that ran before the machine started again: nothing here can prove its end. */
export async function heldBeforeReboot(t, setup, purchase) {
  const { holder, kill } = await journalProcess(t, setup), instance = holder.instance.replace(/\.[0-9a-f-]{36}\./, '.00000000-0000-4000-8000-000000000000.');
  assert.notEqual(instance, holder.instance);
  await kill();
  editSaved(setup, purchase, ({ snapshot }) => { snapshot.holder = { ...holder, instance }; });
}
