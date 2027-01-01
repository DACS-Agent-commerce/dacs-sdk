import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { canonicalize, contentHash, generateCanonicalJobId, sha256Hex } from '@kynesyslabs/dacs';
import { bindFixture } from '../fixtures/tp1-authority-reader.mjs';
import { world } from './payment-proof-world.mjs';

const { bindHostStop } = await import('../../src/host-stop.mjs');
const { createPurchaseService } = await import('../../src/purchases.mjs');
const { createProtocolPurchases, createSellerRequestRecords, registerPlanFlightReader } = await import('../../src/dacs/protocol-purchases.mjs');

async function seed(w) {
  const id = w.seed();
  const { terms, state: { protocol } } = w.get(id);
  const { binding } = await bindFixture();
  const jobId = generateCanonicalJobId();
  terms.protocol = { ...terms.protocol, jobId, wireProfile: binding.profile };
  terms.domain.chainIdentity = binding.profile.chainIdentity;
  const feeLimits = { feeCeilingOs: '10000000000', receiptFeeCeilings: null, buyerMandateCapOs: null };
  const valuesDigest = sha256Hex(canonicalize({ terms, termsHash: contentHash(terms), feeLimits }));
  delete protocol.delivery;
  protocol.stage = 'payment-observed';
  protocol.sessionBegin = { approvalSnapshot: { purchaseId: id, valuesDigest } };
  terms.price.amountOs = '101';
  w.db.prepare('UPDATE write_coordinates SET amount_os = ? WHERE operation_id = ?').run('101', id);
  w.db.prepare('UPDATE operations SET job_id = ?, terms = ?, terms_hash = ?, state = ? WHERE id = ?')
    .run(jobId, JSON.stringify(terms), contentHash(terms), JSON.stringify({ protocol }), id);
  return id;
}

export async function changedApproval(t, path) {
  const w = world(t, path);
  const id = w.db.prepare('SELECT id FROM operations').get()?.id ?? await seed(w);
  const stopped = () => w.state.stopped;
  const service = w.service(options => {
    const protocol = createProtocolPurchases({ ...options, stopped });
    registerPlanFlightReader(bindHostStop(w.protocol, stopped), protocol);
    return createPurchaseService({ ...options, stopped });
  });
  const read = () => w.get(id);
  const check = resumeSuspensionId => service.protocolRecheck({ ...w.args(id), resumeSuspensionId });
  const suspend = () => {
    const holder = { get: read, set() {} };
    createSellerRequestRecords({ db: w.db, ops: w.ops, transaction: w.store.transaction, holder, now: Date.now }).suspend('writes_stopped');
    return read().state.protocol.sellerSuspension.id;
  };
  function held() {
    assert.equal(w.held(), true);
    assert.equal(w.writes(), 1);
    assert.deepEqual([w.stats.continuation, w.stats.completion, w.stats.nonce, w.stats.reads], [0, 0, 0, 0]);
    assert.deepEqual([read().status, read().state.protocol.stage], ['settled_verified', 'payment-observed']);
  }
  held();
  return { ...w, id, read, check, suspend, held, history: () => w.ops.history(id) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const w = await changedApproval(null, process.argv[2]);
  const answer = await w.check(w.suspend());
  assert.deepEqual(answer.verification, { outcome: 'not_matched_yet' });
  w.held();
  process.kill(process.pid, 'SIGKILL');
}
