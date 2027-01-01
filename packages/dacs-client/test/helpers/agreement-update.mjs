import '../../../../test/wire/privateProfile.mjs';
// One process of the seller's side of an update: `directory step`. `signed` stops with a signed Agreement and an open seller session;
// `resume` starts the next program, which no longer knows the profile of that session. two-sided-update-child.mjs has the buyer's side.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { mock } from 'node:test';
import { deserialize, serialize } from 'node:v8';
import { sourceText, useNextProfile, useTP2 } from './next-profile.mjs';

const [directory, step] = process.argv.slice(2);
// The world fixes Date.now at its opening.
const realNow = Date.now.bind(Date);
const file = (name) => join(directory, name);
const prior = step === 'resume' ? deserialize(readFileSync(file('start'))) : null;
if (prior) useNextProfile(null);
else useTP2();

// Stop after the transaction, before the next seller command.
if (!prior) registerHooks({ load(url, context, next) {
  const loaded = next(url, context);
  if (!url.endsWith('/protocol-purchases.mjs')) return loaded;
  const line = 'return continueWalletAgreement(current,';
  return { ...loaded, source: sourceText(loaded.source).replace(line, 'globalThis.stopAgreement(); ' + line) };
} });

await import('../../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { delegatedBuyerWorld } = await import('./delegated-buyer-world.mjs');
const { plannedPaidPurchase } = await import('./paid-receipt-steps.mjs');
const { openDurableWalletJournal } = await import('../../src/wallet/durable-journal.mjs');
const { registerWalletBinding } = await import('../../src/wallet/journal-identity.mjs');
const { TEST_CONNECTION } = await import('../../../dacs-seller/test/helpers/wire-authority-fixture.mjs');
const cleanups = [], t = { mock, after: (fn) => cleanups.push(fn) };
const journal = openDurableWalletJournal({ path: file('buyer/journal.sqlite'), mode: prior ? 'open' : 'create' });
t.after(() => journal.close());
const directories = { data: file('data'), wallet: file('wallet') };
let railAuthority = prior?.railAuthority;
const paidHost = { deadlineSecAfterCommit: 3600, nativeOptions: { directories, retained: prior?.chain ?? null },
  capabilities(built) { railAuthority ??= built.railAuthority; return { ...built, railAuthority }; } };
const agreementStore = { answers: new Map(), journal, connection: { ...TEST_CONNECTION, connectionId: 'TEST-' + step } };
const opened = delegatedBuyerWorld(t, { paid: true, sessionLifetimeMs: 30 * 60_000, agreementStore,
  savedBuyer: file('purchase.sqlite'), createBuyer: !prior, paidHost });

async function begin() {
  const b = await opened;
  registerWalletBinding(b.admission.binding, journal, b.native.buyerKey.claim);
  const count = (kind) => b.native.node.applied.filter(({ artifactKind }) => artifactKind === kind).length;
  // The order starts at the computer's time, by which the next process reads the same order.
  b.advanceBoth(Math.ceil(realNow() / 1000) * 1000 + 60_000 - b.now());
  const { p, signature } = await plannedPaidPurchase(b);
  globalThis.stopAgreement = () => {
    const { state: { protocol }, status } = b.stored(p.id);
    assert.equal(status, 'agreement_pending');
    assert.equal(protocol.sessionDelegation.payload.profile.revision, 'TP-2');
    assert.equal(protocol.signatures.agreement, signature.agreementSignature);
    assert.ok(protocol.sessionBegin.approvalSnapshot.recoveryDigest);
    assert.deepEqual([count('Agreement'), count('FinalityCommitmentRecord')], [0, 0]);
    writeFileSync(file('start'), serialize({ railAuthority, chain: b.native.retain() }));
    process.kill(process.pid, 'SIGKILL');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  };
  await p.call('agreementSubmit', signature);
  assert.fail('the Agreement must reach its saved step: ' + b.stored(p.id).state.protocol.attempts.at(-1)?.reason);
}

// A seller that no longer knows the profile of an open order does not start, so nothing of the order goes on.
try { await (prior ? assert.rejects(opened, { code: 'previous_purchase_open' }) : begin()); }
finally { for (const cleanup of cleanups.reverse()) await cleanup(); }
// The world of a refused start can keep a listener open.
process.exit(0);
