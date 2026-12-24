// A paid order's Deliverable or delivery evidence CREATE stopped around its first signature. When its suspension says that nothing was
// signed, the buyer's next claim after the stop signs it once and sends it once; in every other case it stays suspended and nothing is
// signed again.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalize, finalityCommitmentAddress, sha256Hex } from '@kynesyslabs/dacs';

const { resumeHostWorld, resumeJob } = await import('./helpers/seller-resume-host-world.mjs');
const { AFTER_LEASE_MS, brief, claimMoments } = await import('./helpers/claim-moments.mjs');
const { SUSPENSIONS_ROOT } = await import('../src/dacs/effect-history.mjs');
const { suspensionState } = await import('../src/dacs/operation-suspension.mjs');
const { deliverableAddress, deliveryEvidenceAddress } = await import('../src/dacs/purchase-protocol.mjs');
const { setKitOperationGuardForTest: setGuard } = await import('../src/kit-operation-guard.mjs');

const TEST = { timeout: 600_000 };
const KINDS = [['Deliverable', deliverableAddress], ['delivery evidence', deliveryEvidenceAddress]];

/**
 * The resume world with an operator who says yes. `asked(address, act)` runs `act()` once, as the operator approves the CREATE at
 * `address`: its pass has not opened, and nothing is signed. `signed(address, act)` runs it once at the first node request after that
 * CREATE's key was used: no confirmation was made, and no store has the signed bytes. `stopped()` resolves the operation of the CREATE
 * stopped last: `{ id, lane(), signatures(), rewrite(edit) }`, its suspension records, its signatures, and an edit of its first record.
 * `claim(jobId)` is the buyer's next claim, past the lease.
 */
async function deliveryWorld(t) {
  const approvals = new Map();
  const r = await resumeHostWorld(t, { operator: async ({ request }) => {
    const { logicalAddress } = request.content ?? {}, act = approvals.get(logicalAddress);
    approvals.delete(logicalAddress);
    act?.();
    return true;
  } });
  const moments = claimMoments(r), directory = r.files.dataDirectory, kill = join(directory, 'KILL'), known = new Set();
  let suffix = 0;
  const asked = (address, act) => { approvals.set(address, act); return () => !approvals.has(address); };
  return { r, moments, asked, kill: () => writeFileSync(kill, ''), lift: () => rmSync(kill), newJob: () => resumeJob(++suffix),
    signed(address, act) {
      let ran = false;
      asked(address, () => {
        const from = moments.log().length;
        const remove = r.world.addReply(() => {
          if (!ran && moments.log().slice(from).some(({ event }) => event === 'sign')) { ran = true; act(); remove(); }
          return undefined;
        });
      });
      return () => ran;
    },
    async stopped() {
      const added = (await suspensionState(directory)).filter(({ operationId, state }) => operationId?.startsWith('demo/artifact/') && state === 'suspended' && !known.has(operationId));
      assert.equal(added.length, 1, 'the stop suspended this CREATE and no other');
      const [{ operationId: id }] = added, lane = join(directory, ...SUSPENSIONS_ROOT, sha256Hex(id));
      const records = () => readdirSync(lane).sort().map((name) => JSON.parse(readFileSync(join(lane, name), 'utf8')));
      known.add(id);
      return { id, lane: () => records().map(({ state, unsigned }) => [state, unsigned ?? null]),
        signatures: () => moments.log().filter((entry) => entry.event === 'sign' && entry.id === id).length,
        rewrite: (edit) => writeFileSync(join(lane, readdirSync(lane)[0]), `${canonicalize(edit(records()[0]))}\n`) };
    },
    claim: (jobId) => { r.clock.advance(AFTER_LEASE_MS); return r.payment(jobId); },
    async deliveredOnce(jobId, address, operation, kind) {
      const answer = await this.claim(jobId);
      moments.assertDelivered(jobId, answer);
      assert.deepEqual([operation.signatures(), r.broadcasts(jobId, address).length], [1, 1], `${kind}: signed once and sent once`);
    },
    async staysSuspended(jobId, address, operation, signatures, kind) {
      const before = operation.lane(), answer = await this.claim(jobId);
      assert.notEqual(answer.body?.delivery?.status, 'delivered', `${kind}: ${brief(answer)}`);
      assert.deepEqual([operation.signatures(), r.broadcasts(jobId, address), operation.lane()], [signatures, [], before], `${kind}: nothing is signed or sent, and the suspension stays`);
    } };
}
// Pays a new order that `arm` stops at its CREATE at `address`. Resolves the CREATE's operation.
async function payStopped(w, jobId, address, arm) {
  const stopped = arm(address), refused = await w.r.pay(jobId);
  assert.ok(stopped(), brief(refused));
  assert.notEqual(refused.body?.delivery?.status, 'delivered', brief(refused));
  assert.deepEqual([w.r.confirms(jobId, address), w.r.broadcasts(jobId, address)], [[], []], 'nothing reached the node');
  return w.stopped();
}

for (const [title, restart] of [['in the same process', null], ['after one restart', 'KILL removed'], ['after a restart under KILL', 'KILL present']]) {
  test(`KILL before the first signature of a paid order's delivery CREATE: once it is removed, ${title}, the next claim signs and sends that CREATE once`, TEST, async (t) => {
    const w = await deliveryWorld(t);
    for (const [kind, addressOf] of KINDS) {
      const jobId = w.newJob(), address = addressOf(jobId);
      const operation = await payStopped(w, jobId, address, (at) => w.asked(at, w.kill));
      assert.deepEqual([operation.lane(), operation.signatures()], [[['suspended', true]], 0], `${kind}: the suspension says that nothing was signed`);
      if (restart === 'KILL present') await w.moments.restart();
      w.lift();
      if (restart === 'KILL removed') await w.moments.restart();
      await w.deliveredOnce(jobId, address, operation, kind);
      assert.deepEqual(operation.lane(), [['suspended', true], ['resumed', true]], kind);
    }
  });
}

test('two stops in a row before the first signature of a paid order\'s delivery CREATE leave one signature in the end', TEST, async (t) => {
  const w = await deliveryWorld(t);
  for (const [kind, addressOf] of KINDS) {
    const jobId = w.newJob(), address = addressOf(jobId), stop = (at) => w.asked(at, w.kill);
    const operation = await payStopped(w, jobId, address, stop);
    w.lift();
    // The second stop comes inside the pass that cleared the first one, at its last network read before the signature: the one after it
    // read the reference block.
    const again = w.asked(address, () => {
      let near = false;
      const remove = w.r.world.addReply((row) => {
        const message = row.body?.params?.[0]?.message;
        near ||= message === 'getLastBlockNumber' && operation.lane().length === 2;
        if (near && message === 'getNetworkInfo') { remove(); w.kill(); }
        return undefined;
      });
    });
    const refused = await w.claim(jobId);
    assert.ok(again(), kind);
    assert.notEqual(refused.body?.delivery?.status, 'delivered', `${kind}: ${brief(refused)}`);
    assert.deepEqual(operation.lane(), [['suspended', true], ['resumed', true], ['suspended', true]], kind);
    w.lift();
    await w.deliveredOnce(jobId, address, operation, kind);
    assert.equal(operation.lane().length, 4, kind);
  }
});

test('a suspension of a paid order\'s delivery CREATE without its mark, or with an edited one, stays, and nothing is signed', TEST, async (t) => {
  const w = await deliveryWorld(t);
  for (const [kind, addressOf] of KINDS) {
    for (const [edit, change] of [['no mark', ({ unsigned, ...record }) => { void unsigned; return record; }], ['an edited mark', (record) => ({ ...record, unsigned: 'yes' })]]) {
      const jobId = w.newJob(), address = addressOf(jobId);
      const operation = await payStopped(w, jobId, address, (at) => w.asked(at, w.kill));
      operation.rewrite(change);
      w.lift();
      await w.staysSuspended(jobId, address, operation, 0, `${kind}, ${edit}`);
    }
  }
});

test('the operation guard switched off before the first signature of a paid order\'s delivery CREATE suspends it without the mark, and it stays suspended once the guard is on again', TEST, async (t) => {
  t.after(() => setGuard('testnet-tp1'));
  const w = await deliveryWorld(t);
  for (const [kind, addressOf] of KINDS) {
    const jobId = w.newJob(), address = addressOf(jobId);
    const operation = await payStopped(w, jobId, address, (at) => w.asked(at, () => setGuard('off')));
    setGuard('testnet-tp1');
    assert.deepEqual(operation.lane(), [['suspended', null]], kind);
    await w.staysSuspended(jobId, address, operation, 0, kind);
  }
});

test('KILL right after the signature of a paid order\'s delivery CREATE, before anything keeps its bytes, suspends it without the mark: after a restart it stays suspended and is not signed again', TEST, async (t) => {
  const w = await deliveryWorld(t);
  for (const [kind, addressOf] of KINDS) {
    const jobId = w.newJob(), address = addressOf(jobId);
    const operation = await payStopped(w, jobId, address, (at) => w.signed(at, w.kill));
    assert.deepEqual([operation.lane(), operation.signatures()], [[['suspended', null]], 1], kind);
    w.lift();
    await w.moments.restart();
    await w.staysSuspended(jobId, address, operation, 1, kind);
  }
});

test('a second KILL, before the next signature, puts no mark over the suspension of a delivery CREATE that was signed: it is not signed again', TEST, async (t) => {
  const w = await deliveryWorld(t);
  for (const [kind, addressOf] of KINDS) {
    const jobId = w.newJob(), address = addressOf(jobId);
    const operation = await payStopped(w, jobId, address, (at) => w.signed(at, w.kill));
    w.lift();
    const again = w.asked(address, w.kill);
    await w.claim(jobId);
    assert.ok(again(), `${kind}: the next claim asked again, and KILL came as it was approved`);
    assert.deepEqual(operation.lane(), [['suspended', null]], `${kind}: one record, without the mark`);
    w.lift();
    await w.staysSuspended(jobId, address, operation, 1, kind);
  }
});

test('KILL before the first signature of an unpaid order\'s commitment CREATE suspends it without the mark, and it stays suspended once KILL is removed', TEST, async (t) => {
  const w = await deliveryWorld(t), jobId = w.newJob(), address = finalityCommitmentAddress(jobId);
  await w.r.agree(jobId);
  const stopped = w.asked(address, w.kill), refused = await w.r.commit(jobId);
  assert.ok(stopped() && refused.status !== 200, brief(refused));
  const operation = await w.stopped();
  assert.deepEqual(operation.lane(), [['suspended', null]]);
  w.lift();
  w.r.clock.advance(AFTER_LEASE_MS);
  assert.notEqual((await w.r.commit(jobId)).status, 200);
  assert.deepEqual([operation.signatures(), w.r.broadcasts(jobId, address), operation.lane()], [0, [], [['suspended', null]]]);
});
