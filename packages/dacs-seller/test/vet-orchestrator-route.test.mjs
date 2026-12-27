import test from 'node:test';
import assert from 'node:assert/strict';
import { deadRefusedCreate } from '../src/dacs/native-dem-delivery-consumer.mjs';
import { orchestratorFixture, SELLER, BUYER, JOB, address, copy, assertPresent, blocked } from './helpers/vet-orchestrator-fixture.mjs';
test("W resumable answers null for: another binding; another or unsupported retained mode; a seller or same-binding buyer record that fails the strict check for its party's exact bundle and requirement, or whose receipt is not verified finalized and established; an address whose intent has an unknown outcome; and an address that reads plain absence, or hasIntent:false, without the anchor's no-intent proof. Each sits beside a control that answers {writes:1} or {writes:2}", async (t) => { for (const fault of ['binding', 'counterparty', 'unsupported', 'seller-bundle', 'buyer-requirement', 'seller-receipt', 'buyer-receipt', 'unknown', 'plain', 'false-intent', 'control'])
    await t.test(fault, async (t) => { const f = await orchestratorFixture(t); f.controls.beforePublish = ({ logicalAddress }) => { if (logicalAddress === address(BUYER))
        throw new Error('TEST buyer no intent'); }; await assert.rejects(f.run()); const p = f.fresh(); if (fault === 'control') {
        assert.deepEqual(await p.resumableBuyer(f.input), { writes: 1 });
        return;
    } let input = copy(f.input); if (fault === 'binding')
        input.scope.price.amount = '99'; if (['counterparty', 'unsupported'].includes(fault)) {
        const [key] = (await f.base.entries())[0];
        await f.base.update(key, row => { row.binding.vetMode = fault; return row; });
    } if (fault === 'seller-bundle')
        f.records.get(address(SELLER)).artifact.bundleHash = 'a'.repeat(64); if (fault === 'seller-receipt')
        f.records.get(address(SELLER)).receipt.state = 'included'; if (['buyer-requirement', 'buyer-receipt'].includes(fault)) {
        f.controls.beforePublish = null;
        assertPresent(await f.run(f.fresh()));
        f.records.get(address(BUYER))[fault === 'buyer-requirement' ? 'artifact' : 'receipt'][fault === 'buyer-requirement' ? 'requirementHash' : 'state'] = fault === 'buyer-requirement' ? 'a'.repeat(64) : 'included';
    } if (['unknown', 'plain', 'false-intent'].includes(fault)) {

        const anchor = { ...f.config.anchor, readRetained: async ({ logicalAddress, ...options }) => logicalAddress === address(BUYER) ? fault === 'unknown' ? { status: 'indeterminate' } : { status: 'absent', ...(fault === 'false-intent' ? { hasIntent: false } : {}) } : f.config.anchor.readRetained({ logicalAddress, ...options }) };
        assert.equal(await f.provider({ anchor }).resumableBuyer(input), null);
    }
    else
        assert.equal(await p.resumableBuyer(input), null); }); });
test("every Vet-backed W answer freshly reads both records and requires strictly valid records and verified finalized, established receipts; no fault yields present, including a joined answer and a previously answered context. For the partial-failure path, finalize the seller record, fail the buyer CREATE before any intent (a failed anchor step with proven unsigned absence), then inject each seller receipt fault before retry: no new signature or CREATE and no present. Faults target existing records; an expected missing record is allowed only while resuming its missing write, never in a successful answer. Each cell has an unchanged finalized control; partial-failure and resume controls write only what is missing and never re-sign the seller. Agent restart and its receipt-fault matrix run at P08b's head in T6, T11 and T23, which consume these fixtures without adding an agent dependency to P08a (resumed)", async (t) => { for (const state of ['accepted', 'included', 'unknown', 'dropped', 'replaced', 'reorged', 'absent', 'throws', 'finalized'])
    await t.test(state, async (t) => { const f = await orchestratorFixture(t); f.controls.beforePublish = ({ logicalAddress }) => { if (logicalAddress === address(BUYER))
        throw new Error('TEST missing buyer intent'); }; await assert.rejects(f.run()); f.controls.beforePublish = null; const signs = f.controls.signatures.length, creates = f.controls.creates.length; f.controls.fault = { party: address(SELLER), state }; const p = f.fresh(); if (state === 'finalized') {
        assert.deepEqual(await p.resumableBuyer(f.input), { writes: 1 });
        assertPresent(await f.run(p));
        assert.equal(f.controls.signatures.length, 2);
        assert.equal(f.controls.creates.length, 2);
    }
    else {
        let out;
        try {
            out = await p.resumableBuyer(f.input);
        }
        catch { }
        assert.equal(out ?? null, null);
        assert.equal(f.controls.signatures.length, signs);
        assert.equal(f.controls.creates.length, creates);
    } }); });

// An anchor whose publication of the seller's or the buyer's record answers `result`, and whose list of the job's CREATEs with an
// 'earlier-possible' history is `listed` (a function may throw).
const lostWrite = (f, party, result, listed) => ({ ...f.config.anchor, publish: async (request) => (request.logicalAddress === address(party) ? result : f.config.anchor.publish(request)),
  ...(listed === null ? {} : { withheldCreates: async (request) => { assert.deepEqual(request, { jobId: JOB, history: 'earlier-possible' }); return listed(); } }) });
const createOf = (party, artifactKind = 'CompositeVerificationRecord') => ({ logicalAddress: address(party), artifactKind });

test('a failed Vet write is marked unknown only when its outcome is not known and the dispatch history lists that CREATE as one that may have left; the failure reads the same without the mark', async (t) => {
  const UNKNOWN = { status: 'indeterminate' }, REFUSED = { status: 'rejected', reason: 'TEST refused' };
  for (const party of [SELLER, BUYER]) {
    const role = party === SELLER ? 'seller' : 'buyer', other = party === SELLER ? BUYER : SELLER;
    const cells = [
      ['listed', UNKNOWN, () => [createOf(party)], true], ['nothing listed', UNKNOWN, () => [], undefined], ['another address listed', UNKNOWN, () => [createOf(other)], undefined],
      ['another kind listed', UNKNOWN, () => [createOf(party, 'Deliverable')], undefined], ['the list fails', UNKNOWN, () => { throw new Error('TEST the list failed'); }, undefined],
      ['no list', UNKNOWN, null, undefined], ['refused and listed', REFUSED, () => [createOf(party)], undefined],
    ];
    for (const [name, result, listed, marked] of cells) await t.test(`${role}: ${name}`, async (t) => {
      const f = await orchestratorFixture(t), error = await blocked(() => f.run(f.provider({ anchor: lostWrite(f, party, result, listed) })));
      assert.ok(error instanceof Error);
      assert.equal(error.vetWriteUnknown, marked);
      assert.deepEqual([error.message, error.code], [result === UNKNOWN ? `${role} Vet record write failed (indeterminate: the write outcome is not known yet)` : `${role} Vet record write failed (rejected: the anchor rejected the write)`, undefined]);
    });
  }
});

test('for a kept start the resumable answer also says that both records landed or that a CREATE can never land; any other caller gets null, and finishing from landed records signs and publishes nothing', async (t) => {
  const f = await orchestratorFixture(t);
  await blocked(() => f.run(f.provider({ anchor: lostWrite(f, BUYER, { status: 'indeterminate' }, () => [createOf(BUYER)]) })));
  const unknown = f.fresh({ anchor: { ...f.config.anchor, readRetained: async (request) => (request.logicalAddress === address(BUYER) ? { status: 'indeterminate' } : f.config.anchor.readRetained(request)) } });
  assert.deepEqual([await unknown.resumableBuyer(f.input), await unknown.resumableBuyer(f.input, { keptStart: true })], [null, null]);
  const dead = f.fresh({ anchor: { ...f.config.anchor, readRetained: async (request) => (request.logicalAddress === address(BUYER) ? deadRefusedCreate('TEST never lands') : f.config.anchor.readRetained(request)) } });
  assert.deepEqual([await dead.resumableBuyer(f.input), await dead.resumableBuyer(f.input, { keptStart: true })], [null, { writes: 0, kept: 'refused' }]);
  // The buyer's record lands with the bytes the step kept.
  const [kept] = Object.values((await f.row()).ops.buyer.checkpoints).filter((checkpoint) => checkpoint.stage === 'composite-submitting');
  f.records.set(address(BUYER), { status: 'present', artifact: copy(kept.record), receipt: f.receipt(address(BUYER), kept.record) });
  const p = f.fresh(), made = [f.controls.signatures.length, f.controls.creates.length];
  assert.deepEqual([await p.recoverBuyer(f.input), await p.resumableBuyer(f.input), await p.resumableBuyer(f.input, { keptStart: true })], [null, null, { writes: 0, kept: 'landed' }]);
  assertPresent(await f.run(p));
  assert.deepEqual([f.controls.signatures.length, f.controls.creates.length], made);
});
