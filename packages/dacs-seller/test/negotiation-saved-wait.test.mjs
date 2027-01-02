import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import './helpers/kit-guard-fixture.mjs';
import { initial, jobId } from './helpers/negotiation-store.mjs';

const { createTalkStore } = await import('../src/dacs/negotiation/store.mjs');
const { createTalkPlacePorts } = await import('../src/dacs/negotiation/place-ports.mjs');
const { createTalkReservations } = await import('../src/dacs/negotiation/reservations.mjs');
const { createAgreementReader } = await import('../src/dacs/negotiation/agreement-step.mjs');
const { needsDecision } = await import('../src/dacs/negotiation/talk-schema.mjs');
const { provenEnd } = await import('../src/dacs/negotiation/proven-end.mjs');

for (const form of ['observed', 'missing', 'mismatch']) {
  test('the seller retains old proposal bytes through B and frees one unsigned place after restart, ' + form, async t => {
    const dataDirectory = await realpath(await mkdtemp(join(tmpdir(), 'saved-wait-')));
    t.after(() => rm(dataDirectory, { recursive: true, force: true }));
    const first = initial(), { buyer, seller } = first.binding;
    const B = Date.now() + 600_000, now = () => at;
    let at = B;
    const binding = { jobId, buyer, seller, wallet: '0x' + buyer.split(':').at(-1), operationId: jobId,
      listingPin: { listingId: 'quote', version: 1, contentHash: sha256Hex('pin') }, contextScopeHash: sha256Hex(jobId),
      session: { id: 'session', expiresAt: B + 1_800_000 } };
    const open = async () => {
      const { talk, lifecycle } = await createTalkStore({ dataDirectory });
      const ports = createTalkPlacePorts({ seller, lifecycle, now, records: { retainsCommitmentWork: () => false,
        retainsPaymentWork: () => false, holdsRecordedPayment: () => false, inspectWireOperation: () => ({ state: 'none' }) } });
      const reservations = createTalkReservations(() => null, { talk, ...ports, now, maxOpenTalks: 1, maxOpenPerBuyer: 1,
        settings: first.settings, settingsRevision: first.settingsRevision, cleanup: () => 'negotiate-failed' });
      return { talk, reservations, load: async () => (await talk.load('seller', jobId)).record };
    };
    const start = await open();
    assert.equal((await start.talk.create({ ...first, B, binding })).status, 'created');
    const staged = form === 'observed' ? [{ bytes: 'plan', observedAt: first.lastClock, verdict: 'agreement' }]
      : [{ kind: 'propose', bytes: 'plan', arrivedAt: first.lastClock,
        ...(form === 'mismatch' && { label: sha256Hex('other'), packetId: 'other' }) }];
    // The old writer accepted these entries. Use its saved envelope, independent of today's creation checks.
    const root = join(dataDirectory, 'seller', 'negotiation');
    const path = join(root, sha256Hex('seller\0' + jobId), 'talk.json');
    const { body } = JSON.parse(await readFile(path, 'utf8'));
    body.record.staged = staged;
    const mac = createHmac('sha256', await readFile(join(root, 'integrity.key')))
      .update('seller-talk:record:v1:').update(canonicalize(body)).digest('hex');
    await writeFile(path, canonicalize({ body, mac }));
    for (const handle of [start, await open()]) {
      const row = await handle.load();
      assert.deepEqual(row?.staged, staged);
      assert.equal(needsDecision(row.staged[0]), true);
      assert.equal(provenEnd(row, { session: { status: 'aborted' }, outbox: [] }, at), undefined);
      const reader = createAgreementReader({});
      assert.deepEqual(reader.waiting(row), []);
      assert.equal(reader.proposalBytes(row, 'other'), null);
      assert.deepEqual(await handle.reservations.sweep(), { ok: true, value: { used: 1, limit: 1 } });
    }
    at++;
    for (let i = 0; i < 2; i++) {
      const handle = await open();
      assert.deepEqual(await handle.reservations.sweep(), { ok: true, value: { used: 0, limit: 1 } });
      const row = await handle.load();
      assert.equal(row.terminalCause, 'late');
      assert.deepEqual(row.staged, staged);
      assert.equal(row.purchase, undefined);
    }
  });
}
