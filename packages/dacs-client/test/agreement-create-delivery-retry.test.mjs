import test from 'node:test';
import assert from 'node:assert/strict';
import { agreementCreateWorld } from './helpers/agreement-create-world.mjs';

const { awaitsProof } = await import('../src/dacs/prepared-create-end.mjs');
const CLAIM = 'protocol_wallet_anchor_claimed', REFUSED = 'protocol_wallet_anchor_release_refused';

for (const stage of ['prepared', 'handoff-issued']) {
  test(stage + ' keeps the wallet fence across changing host answers until a matching closure', async t => {
    let reads = 0, answer;
    const w = agreementCreateWorld(t, {
      onAgreementCreateClaimed({ operationId, requestHash }) {
        w.db.prepare('INSERT INTO requests VALUES (?, ?)').run(operationId, requestHash);
      },
      readAgreementDelivery({ operationId }) {
        reads++;
        if (!answer) throw new Error('TEST host offline');
        const { requestHash } = w.db.prepare('SELECT requestHash FROM requests WHERE id = ?').get(operationId);
        return { operationId, complete: true, delivery: { requestHash, ...answer } };
      },
    });
    w.db.exec('CREATE TABLE requests (id TEXT PRIMARY KEY, requestHash TEXT)');
    const id = w.purchase();
    if (stage === 'prepared') w.onPut = (_, row) => { if (row.stage === 'handoff-issued') throw new Error('TEST before handoff'); };
    else w.at = point => { if (point === 'handoff') throw new Error('TEST after handoff'); };
    await w.submit(id);
    w.onPut = w.at = undefined;
    if (stage === 'prepared') await w.cancel(id);
    else {
      w.passWindow(id);
      w.ops.transition(id, 'agreement_pending', 'expired');
    }
    const [claim] = w.events(id, CLAIM), next = w.purchase(), plan = await w.planOf(id);
    assert.equal(plan.stage, stage);
    const { terms, termsHash, accountId } = w.row(id), { chainIdentity, network } = w.source.pins;
    const mark = { deliveryId: 'page-' + id, accountId, operationId: id, termsHash, wallet: terms.buyer.wallet,
      jobId: terms.protocol.jobId, network, chainIdentity, ...claim, state: 'claimed' };
    const complete = { state: 'retired', signer: 'closed-unused', mark };
    const requests = w.wallet.requests;
    for (const delivery of [{ state: 'claimed' }, undefined, { ...complete, mark: { ...mark, termsHash: 'wrong' } }]) {
      w.reopen(w.directory, stage === 'prepared' ? { onAgreementCreateClaimed: undefined } : {});
      answer = delivery;
      const code = answer?.state === 'claimed' ? 'agreement_handoff_issued' : 'agreement_delivery_unproven';
      await assert.rejects(w.retire(id), error => error.code === code && awaitsProof(error));
      const before = reads;
      await w.submit(next);
      assert.equal(reads, before + 1);
      assert.match(w.row(next).state.protocol.attempts.at(-1).reason, /wallet-fenced/);
      assert.deepEqual(await w.planOf(id), plan);
      assert.deepEqual([w.events(id, REFUSED), w.events(next, CLAIM), w.wallet.requests, w.node.broadcasts], [[], [], requests, 0]);
    }
    w.reopen();
    answer = complete;
    const before = reads;
    await w.submit(next);
    w.reopen();
    assert.equal(reads, before + 2);
    assert.deepEqual((await w.planOf(id)).retirement.mark, mark);
    assert.equal(w.row(id).status, stage === 'prepared' ? 'cancelled' : 'expired');
    assert.equal(w.events(id, 'protocol_wallet_anchor_not_issued').length, 1);
    assert.equal(w.events(next, CLAIM).length, 1);
    assert.equal((await w.planOf(next)).stage, 'verified');
    assert.equal(w.node.broadcasts, 1);
  });
}
