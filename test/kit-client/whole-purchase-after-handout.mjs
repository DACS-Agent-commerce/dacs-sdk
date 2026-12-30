// What may still happen to a two-sided order whose payment was handed out: the account searches its payment after the
// link has ended, or the seller loses its state file. Both Vet records, the Agreement and the approval are the program's own.
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { checkSellerStart } from '../../packages/dacs-seller/src/dacs/seller-start.mjs';
import { reopen } from './whole-restart-seller.mjs';

const LINK_ENDED_MS = 8 * 86_400_000;
const NOT_FOUND = { code: 'not_found' };

function reader(world, operationId) {
  const read = check => {
    const db = new DatabaseSync(join(world.options.stateDir, 'purchases.sqlite'), { readOnly: true });
    try { return check(db); } finally { db.close(); }
  };
  return {
    snapshot: () => read(db => [
      db.prepare('SELECT * FROM operations WHERE id = ?').get(operationId),
      db.prepare('SELECT * FROM write_coordinates WHERE operation_id = ?').get(operationId),
      db.prepare('SELECT * FROM operation_events WHERE operation_id = ? ORDER BY rowid').all(operationId),
    ]),
    settled: () => read(db => db.prepare("SELECT count(*) AS n FROM operation_events WHERE operation_id = ? AND type = 'settled_verified'").get(operationId).n),
  };
}

const effects = (world, signatures) => [world.prompts.length, world.signedTransactions.length, world.nativeSignatures.length,
  world.node.broadcasts.length, world.node.applied.size, signatures()];

const searches = {
  async 'search-owner'({ world, service, owner, txHash, settled, signatures, writtenOnce }) {
    const before = effects(world, signatures), asked = world.sellerCalls.length;
    const { operation, verification } = await service.protocolRecheck(owner);
    assert.equal(verification.outcome, 'verified');
    assert.equal(verification.txHash, txHash);
    assert.equal(operation.status, 'settled_verified');
    assert.equal(writtenOnce(world, 'native').hash, txHash);
    assert.equal(settled(), 1);
    assert.deepEqual(effects(world, signatures), before);
    assert.equal(world.sellerCalls.length, asked);
  },
  async 'search-account'({ service, owner, snapshot }) {
    const before = snapshot();
    for (const request of [{ ...owner, accountId: 'TEST-other' }, { ...owner, operationId: 'TEST-missing' }]) {
      await assert.rejects(service.protocolRecheck(request), { ...NOT_FOUND, message: 'purchase not found for this account' });
      assert.deepEqual(snapshot(), before);
    }
  },
  // packages/dacs-client/README.md: an ended link still reads a handed-out payment. Everything that acts needs a live link.
  async 'search-link'({ world, service, owner, auth: link, txHash, snapshot, signatures }) {
    async function onlyReads(status) {
      const before = snapshot(), effected = effects(world, signatures), asked = world.sellerCalls.length;
      assert.equal(service.portalOperation(link.operationId, link.token).status, status);
      assert.equal(service.portalEvidence(link.operationId, link.token).actionable, false);
      for (const request of [{ ...owner, token: undefined }, { ...link, token: 'TEST-wrong' }, { ...link, resume: true }]) {
        await assert.rejects(service.protocolRecheck(request), NOT_FOUND);
      }
      for (const act of [() => service.issueApprovalChallenge({ ...link, address: world.options.buyerAddress }), () => service.prepareHandoff(link),
        () => service.nativePaymentLane({ ...link, key: 'TEST' })]) await assert.rejects(async () => act(), NOT_FOUND);
      assert.deepEqual(snapshot(), before);
      assert.deepEqual(effects(world, signatures), effected);
      assert.equal(world.sellerCalls.length, asked);
    }
    await onlyReads('payment_handoff');
    assert.equal((await service.protocolRecheck(owner)).operation.status, 'settled_verified');
    await onlyReads('settled_verified');
    const settled = snapshot(), asked = world.sellerCalls.length;
    assert.equal((await service.protocolRecheck(link)).verification.txHash, txHash);
    await assert.rejects(service.reportWalletResult({ ...link, txHash }), NOT_FOUND);
    assert.deepEqual(snapshot(), settled);
    assert.equal(world.sellerCalls.length, asked);
  },
  async 'search-twice'({ service, owner, settled }) {
    const look = () => service.protocolRecheck(owner);
    const answers = await Promise.all([look(), look()]);
    assert.deepEqual(answers.map(a => a.operation.status), ['settled_verified', 'settled_verified']);
    assert.equal(settled(), 1);
  },
  async 'search-unpaid'({ world, buyer, service, owner, snapshot }) {
    const before = snapshot();
    assert.deepEqual((await service.protocolRecheck(owner)).verification, { outcome: 'no_transaction_reported' });
    assert.deepEqual(snapshot(), before);
    await assert.rejects(service.prepare({ ...world.selection(buyer), idempotencyKey: 'TEST-next' }), { code: 'unresolved_payment' });
    assert.deepEqual(world.nativeSignatures, []);
  },
};

/** The link has ended and the buyer has started again before the account searches. */
export async function searchAfterLinkEnd(scenario, { world, restartBuyer, accountId, auth, ...rest }) {
  world.clock.advance(LINK_ENDED_MS);
  const buyer = await restartBuyer(), service = buyer.purchaseService;
  await searches[scenario]({ world, buyer, service, auth, owner: { operationId: auth.operationId, accountId },
    ...reader(world, auth.operationId), ...rest });
}

/** The payment is on the chain and the seller has lost its state file: it does not start, and nothing is signed or sent. */
export async function lostSellerState({ world, jobId, signatures, assertNotWritten }) {
  const { dataDirectory } = world, now = () => Date.now();
  const transport = new DatabaseSync(join(dataDirectory, 'transport', 'transport.sqlite'), { readOnly: true });
  let revision;
  try { revision = JSON.parse(transport.prepare('SELECT profile FROM kit_purchase_profiles WHERE job = ?').get(jobId).profile).revision; }
  finally { transport.close(); }
  const before = effects(world, signatures);
  await world.started.close();
  rmSync(join(dataDirectory, 'seller', 'seller-state.sqlite'));
  assert.doesNotThrow(() => checkSellerStart(dataDirectory, [revision], { now }));
  assert.throws(() => checkSellerStart(dataDirectory, [], { now }), { code: 'previous_purchase_open' });
  await assert.rejects(reopen(world), { code: 'seller_state_missing_database', status: 503 });
  assert.deepEqual(effects(world, signatures), before);
  assertNotWritten(world, ['SettlementEvidence', 'Deliverable']);
}
