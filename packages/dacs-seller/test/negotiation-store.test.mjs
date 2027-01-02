import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { canonicalize, sha256Hex, signedBytes } from '@kynesyslabs/dacs';
import { createTalkStore, readTalkSnapshot } from '../src/dacs/negotiation/store.mjs';
import { initial, jobId, entry, opened, saved, lifecycleRecord } from './helpers/negotiation-store.mjs';

const role = 'seller';
const other = jobId.slice(0, -1) + 'F';
const digest = sha256Hex(role + '\0' + jobId);
const held = { ok: false, code: 'store' };
const swap = (store, record) => store.compareAndSwap(role, jobId, record.revision - 1, record);
const load = (store) => store.load(role, jobId);

async function world(t) {
  const dataDirectory = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'TEST-quote-')));
  t.after(() => fs.rm(dataDirectory, { recursive: true, force: true }));
  const root = join(dataDirectory, 'seller', 'negotiation');
  const job = join(root, digest);
  const start = () => createTalkStore({ dataDirectory });
  return { root, job, start, file: join(job, 'talk.json'), material: join(job, 'secrets.json'),
    turn: join(job, 'lifecycle', 'records', digest + '.json'), integrity: join(root, 'integrity.key') };
}

test('both records require an exact creation retry and the next revision', async (t) => {
  const { start } = await world(t);
  const { talk, lifecycle } = await start();
  for (const [store, first] of [[talk, initial()], [lifecycle, await lifecycleRecord()]]) {
    assert.equal((await load(store)).status, 'missing');
    assert.equal((await store.create({ ...first, storeVersion: 0 })).status, 'corrupt');
    assert.equal((await store.create({ ...first, role: 'buyer' })).status, 'corrupt');
    const copy = structuredClone(first);
    const writing = store.create(copy);
    copy.revision = 8;
    assert.deepEqual(await writing, { status: 'created', record: first });
    assert.equal((await store.create(first)).status, 'existing');
    const changed = store === talk ? { ...first, stopped: true } : { ...first, updatedAt: first.updatedAt + 1 };
    assert.equal((await store.create(changed)).status, 'conflict');
    assert.equal((await store.compareAndSwap(role, jobId, 0, { ...changed, revision: 2 })).status, 'corrupt');
    const next = { ...changed, revision: 1 };
    assert.equal((await swap(store, next)).status, 'written');
    assert.equal((await swap(store, next)).status, 'stale');
    assert.deepEqual(await load(store), { status: 'ok', record: next });
  }
  assert.equal((await swap(talk, { ...initial(), revision: 2 })).status, 'corrupt');
  assert.equal((await swap(talk, { ...opened, stopped: true, binding: { ...opened.binding, seller: 'another' } })).status, 'corrupt');
});

test('capacity precedes job locks and one job serializes both stores across handles', async (t) => {
  const { start } = await world(t);
  const { talk } = await start();
  const next = await start();
  await talk.create(initial());
  const first = await lifecycleRecord();
  const events = [];
  await talk.withCapacity(() => talk.withJob(jobId, async () => {
    await assert.rejects(async () => talk.withCapacity(() => {}), /store/);
    await assert.rejects(async () => talk.withJob(other, () => {}), /store/);
    assert.equal((await swap(talk, entry)).status, 'written');
    events.push('inside');
  }));
  const ready = Promise.withResolvers();
  const release = Promise.withResolvers();
  const counting = talk.withCapacity(async () => {
    ready.resolve();
    await release.promise;
    await talk.withJob(jobId, async () => {
      assert.equal((await next.lifecycle.create(first)).status, 'created');
    });
    events.push('counted');
  });
  await ready.promise;
  const capacity = next.talk.withCapacity(() => events.push('capacity'));
  release.resolve();
  await Promise.all([counting, capacity]);
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const holding = talk.withJob(jobId, async () => {
    entered.resolve();
    await gate.promise;
    events.push('released');
  });
  await entered.promise;
  const writing = swap(next.lifecycle, { ...first, revision: 1 }).then((result) => events.push(result.status));
  await next.talk.withJob(other, () => events.push('other'));
  gate.resolve();
  await Promise.all([holding, writing]);
  assert.deepEqual(events, ['inside', 'counted', 'capacity', 'other', 'released', 'written']);
  const results = await Promise.all([swap(talk, opened), swap(next.talk, opened)]);
  assert.deepEqual(results.map(({ status }) => status).sort(), ['stale', 'written']);
});

test('creation and inventory share capacity across handles and follow capacity before job', async (t) => {
  const { start } = await world(t);
  const { talk } = await start();
  const { talk: reader } = await start();
  const [created, snapshot] = await Promise.all([talk.create(initial()), reader.inventory()]);
  assert.equal(created.status, 'created');
  assert.deepEqual(snapshot, { ok: true, value: [initial()] });
  await talk.withJob(other, async () => {
    assert.deepEqual(await reader.inventory(), held);
    assert.equal((await talk.create(initial(other))).status, 'unavailable');
  });
  await talk.withCapacity(async () => {
    assert.deepEqual(await reader.inventory(), snapshot);
    await reader.withJob(other, async () => {
      assert.equal((await talk.create(initial(other))).status, 'created');
    });
  });
  assert.equal((await reader.inventory()).value.length, 2);
});

test('a job lock alone permits an exact creation retry and refuses a new talk', async (t) => {
  const { start } = await world(t);
  const { talk } = await start();
  const retry = () => talk.withJob(jobId, () => talk.create(initial()));
  assert.equal((await retry()).status, 'unavailable');
  assert.deepEqual(await load(talk), { status: 'missing' });
  assert.equal((await talk.create(initial())).status, 'created');
  assert.deepEqual(await retry(), { status: 'existing', record: initial() });
});

test('creation requires capacity for the same account across handles', async (t) => {
  const { start } = await world(t);
  const { talk } = await start();
  const { talk: peer } = await start();
  const { talk: separate } = await (await world(t)).start();
  const create = () => talk.create(initial());
  assert.equal((await separate.withCapacity(create)).status, 'unavailable');
  assert.deepEqual(await load(talk), { status: 'missing' });
  assert.equal((await peer.withCapacity(create)).status, 'created');
});

test('two restarts retain evidence and only the required private material', async (t) => {
  const { start, root, job, file, turn, material, integrity } = await world(t);
  const { talk, lifecycle } = await start();
  const first = await lifecycleRecord();
  await talk.create(initial());
  await lifecycle.create(first);
  await swap(talk, entry);
  assert.equal((await swap(talk, { ...opened, openings: {} })).status, 'corrupt');
  for (const candidate of [opened, saved]) assert.equal((await swap(talk, candidate)).status, 'written');
  for (const path of [root, job]) assert.equal((await fs.stat(path)).mode & 0o777, 0o700);
  for (const path of [file, material, integrity, turn]) assert.equal((await fs.stat(path)).mode & 0o777, 0o600);
  assert.equal((await fs.stat(integrity)).size, 32);
  assert.doesNotMatch(await fs.readFile(file, 'utf8'), /entry-part|opening-part|talk-part/);
  assert.doesNotMatch(await fs.readFile(material, 'utf8'), /entry-part/);
  for (let i = 0; i < 2; i++) {
    const again = await start();
    assert.deepEqual(await load(again.talk), { status: 'ok', record: saved });
    assert.deepEqual(await load(again.lifecycle), { status: 'ok', record: first });
    assert.deepEqual(await again.talk.inventory(), { ok: true, value: [saved] });
  }
  await fs.unlink(material);
  assert.equal((await load((await start()).talk)).status, 'corrupt');
});

test('an absent or unreadable account key holds the account with records', async (t) => {
  const { start, integrity } = await world(t);
  const { talk } = await start();
  await talk.create(initial());
  await fs.chmod(integrity, 0o644);
  assert.deepEqual(await start(), held);
  await fs.chmod(integrity, 0o600);
  await fs.unlink(integrity);
  assert.deepEqual(await start(), held);
  assert.equal((await swap(talk, entry)).status, 'unavailable');
  await assert.rejects(fs.stat(integrity), { code: 'ENOENT' });
});

test('account paths and integrity files must be private and complete', async (t) => {
  for (const account of [{}, { dataDirectory: 'relative' }]) assert.deepEqual(await createTalkStore(account), held);
  const { root, integrity, start } = await world(t);
  const { talk } = await start();
  await talk.create(initial());
  for (const size of [32, 31, 33]) {
    await fs.writeFile(integrity, Buffer.alloc(size, 3));
    assert.deepEqual(await talk.inventory(), held);
    const restarted = await start();
    if (size === 32) assert.deepEqual(await restarted.talk.inventory(), held);
    else assert.deepEqual(restarted, held);
  }
  await fs.unlink(integrity);
  await fs.symlink(join(root, 'missing'), integrity);
  assert.deepEqual(await start(), held);
});

test('only regular integrity temporaries permit initialization and inventory', async (t) => {
  const { root, start } = await world(t);
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const path = join(root, '.integrity.key.' + 'a'.repeat(48) + '.tmp');
  await fs.mkdir(path, { mode: 0o700 });
  assert.deepEqual(await start(), held);
  await fs.rmdir(path);
  await fs.symlink(root, path);
  assert.deepEqual(await start(), held);
  await fs.unlink(path);
  await fs.writeFile(path, 'partial', { mode: 0o600 });
  const { talk } = await start();
  assert.deepEqual(await talk.inventory(), { ok: true, value: [] });
  await fs.unlink(path);
  await fs.mkdir(path, { mode: 0o700 });
  assert.deepEqual(await talk.inventory(), held);
  await fs.rmdir(path);
  await fs.symlink(root, path);
  assert.deepEqual(await talk.inventory(), held);
});

test('a lifecycle requires a talk with matching buyer and seller claims', async (t) => {
  const first = await lifecycleRecord();
  for (const side of ['buyer', 'seller']) {
    const { start } = await world(t);
    const { talk, lifecycle } = await start();
    assert.equal((await lifecycle.create(first)).status, 'unavailable');
    const record = initial();
    record.binding[side] = 'another';
    assert.equal((await talk.create(record)).status, 'created');
    assert.equal((await lifecycle.create(first)).status, 'corrupt');
    assert.equal((await load(lifecycle)).status, 'missing');
  }
});

test('unsupported and malformed authenticated versions hold both stores and inventory', async (t) => {
  const { start, file, turn, integrity, root } = await world(t);
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const bytes = Buffer.alloc(32, 5);
  await fs.writeFile(integrity, bytes, { mode: 0o600 });
  const { talk, lifecycle } = await start();
  const first = await lifecycleRecord();
  await talk.create(initial());
  await lifecycle.create(first);
  for (const [store, path, candidate, version] of [[lifecycle, turn, first, 3], [talk, file, initial(), 2]]) {
    const text = await fs.readFile(path, 'utf8');
    const { mac: original, ...envelope } = JSON.parse(text);
    const record = store === talk ? envelope.body.record : envelope.record;
    for (const storeVersion of [version, 'invalid']) {
      record.storeVersion = storeVersion;
      const domain = store === talk ? 'seller-talk:record:v1:' : 'dacs-rfq-lifecycle-local-store:v1:';
      const mac = createHmac('sha256', bytes).update(domain).update(canonicalize(envelope.body ?? envelope)).digest('hex');
      assert.notEqual(mac, original);
      await fs.writeFile(path, canonicalize({ ...envelope, mac }));
      const status = storeVersion === version ? 'unsupported' : 'corrupt';
      assert.equal((await load(store)).status, status);
      assert.equal((await store.create(candidate)).status, status);
      assert.equal((await swap(store, { ...candidate, revision: 1 })).status, status);
      assert.deepEqual(await talk.inventory(), held);
    }
    await fs.writeFile(path, text);
  }
});

test('inventory checks the job digest against the directory', async (t) => {
  const { start, root, file } = await world(t);
  const { talk } = await start();
  await talk.create(initial());
  const misplaced = join(root, sha256Hex(role + '\0' + other));
  await fs.mkdir(misplaced, { mode: 0o700 });
  await fs.copyFile(file, join(misplaced, 'talk.json'));
  assert.deepEqual(await talk.inventory(), held);
});

test('inventory holds incomplete, altered or misplaced records', async (t) => {
  const { start, file, root, turn } = await world(t);
  const { talk, lifecycle } = await start();
  await talk.create(initial());
  await lifecycle.create(await lifecycleRecord());
  const original = await fs.readFile(file, 'utf8');
  await fs.writeFile(file, original.replace('"stopped":false', '"stopped":true'));
  assert.equal((await load(talk)).status, 'corrupt');
  assert.deepEqual(await talk.inventory(), held);
  await fs.writeFile(file, original);
  await fs.mkdir(join(root, 'unknown'));
  assert.deepEqual(await talk.inventory(), held);
  await fs.rmdir(join(root, 'unknown'));
  await fs.unlink(turn);
  assert.equal((await load((await start()).lifecycle)).status, 'corrupt');
  await fs.unlink(file);
  assert.equal((await (await start()).talk.create(initial())).status, 'corrupt');
});

// Interrupt one publication at its filesystem boundary, then reopen from disk.
async function interrupt(t, method, name, after, run, occurrence = 1) {
  const publish = fs[method];
  let reached = false;
  const hook = t.mock.method(fs, method, async (from, to) => {
    if (reached || basename(to) !== name || --occurrence > 0) return publish(from, to);
    reached = true;
    if (after) await publish(from, to);
    throw new Error('interrupted');
  });
  syncBuiltinESMExports();
  try {
    const result = await run();
    assert.equal(reached, true, name);
    assert.ok(result.status === 'unavailable' || result.ok === false);
    return result;
  } finally { hook.mock.restore(); syncBuiltinESMExports(); }
}

test('interrupted account and record creation preserve only published records', async (t) => {
  for (const after of [false, true]) {
    const { start } = await world(t);
    await interrupt(t, 'link', 'integrity.key', after, start);
    const { talk } = await start();
    await interrupt(t, 'link', 'talk.json', after, () => talk.create(initial()));
    for (let i = 0; i < 2; i++) assert.equal((await load((await start()).talk)).status, after ? 'ok' : 'corrupt');
    const second = await world(t);
    const stores = await second.start();
    await stores.talk.create(initial());
    const first = await lifecycleRecord();
    await interrupt(t, 'link', digest + '.json', after, () => stores.lifecycle.create(first));
    for (let i = 0; i < 2; i++) assert.equal((await load((await second.start()).lifecycle)).status, after ? 'ok' : 'corrupt');
    if (!after) continue;
    for (const written of [false, true]) {
      await interrupt(t, 'rename', digest + '.json', written, () => swap(stores.lifecycle, { ...first, revision: 1 }));
      assert.equal((await load((await second.start()).lifecycle)).record.revision, Number(written));
    }
  }
});

test('private material precedes its reference and entry removal follows the sealed reply', async (t) => {
  for (const [method, target, step, occurrence] of [['link', 'secrets.json', 1], ['rename', 'talk.json', 1],
    ['rename', 'secrets.json', 2], ['rename', 'talk.json', 2], ['rename', 'secrets.json', 2, 2], ['rename', 'talk.json', 3]]) {
    for (const after of [false, true]) {
      const { start, root, material } = await world(t);
      const { talk } = await start();
      const steps = [initial(), entry, opened, saved];
      await talk.create(steps[0]);
      for (let i = 1; i < step; i++) await swap(talk, steps[i]);
      await interrupt(t, method, target, after, () => swap(talk, steps[step]), occurrence);
      const expected = steps[step - 1 + Number((target === 'talk.json' && after) || occurrence === 2)];
      if (occurrence === 2 && !after) {
        const before = await fs.readFile(material, 'utf8');
        assert.match(before, /entry-part/);
        assert.deepEqual((await readTalkSnapshot(root, digest)).talk, opened);
        assert.equal(await fs.readFile(material, 'utf8'), before);
      }
      for (let i = 0; i < 2; i++) assert.deepEqual((await load((await start()).talk)).record, expected);
    }
  }
});

test('entry secret replacement is crash-safe and refuses mismatched drafts', async (t) => {
  const base = initial();
  const makeUnsigned = (entryKey, expiresAt) => ({
    entryVersion: '1',
    jobId,
    buyer: base.binding.buyer,
    seller: base.binding.seller,
    listingRef: { listingId: 'quote', version: 1, contentHash: '1'.repeat(64) },
    origin: 'wss://relay.example.invalid',
    nodeKey: '2'.repeat(64),
    l2psUid: 'dacs-p2-testnet',
    entryKey,
    expiresAt,
  });
  const at = (ms) => base.lastClock + ms;
  const draft1 = {
    ...base,
    revision: 1,
    lastClock: at(1000),
    secrets: { entrySecret: 'secret-one' },
    entry: { identity: 'id-1', bindingIdentity: 'bind-1', requestExpiresAt: at(2000), issuedAt: at(1000), unsigned: makeUnsigned('aa'.repeat(32), at(2000)) },
  };
  const draft2 = {
    ...draft1,
    revision: 2,
    lastClock: at(2000),
    secrets: { entrySecret: 'secret-two' },
    entry: { identity: 'id-2', bindingIdentity: 'bind-1', requestExpiresAt: at(3000), issuedAt: at(2000), unsigned: makeUnsigned('bb'.repeat(32), at(3000)) },
  };

  for (const [target, occurrence, after, expectSecond] of [
    ['secrets.json', 1, false, false],
    ['secrets.json', 1, true, false],
    ['talk.json', 1, false, false],
    ['talk.json', 1, true, true],
    ['secrets.json', 2, false, true],
    ['secrets.json', 2, true, true],
  ]) {
    const { start } = await world(t);
    const { talk } = await start();
    await talk.create(initial());
    assert.equal((await swap(talk, draft1)).status, 'written');
    await interrupt(t, 'rename', target, after, () => swap(talk, draft2), occurrence);
    const loaded = await load((await start()).talk);
    assert.equal(loaded.status, 'ok');
    assert.deepEqual(loaded.record, expectSecond ? draft2 : draft1);
  }

  // Reject mismatched entrySecret when any replacement rule is not met.
  const { start } = await world(t);
  const { talk } = await start();
  await talk.create(initial());
  assert.equal((await swap(talk, draft1)).status, 'written');
  for (const bad of [
    { ...draft2, entry: { ...draft2.entry, identity: 'id-1' } },
    { ...draft2, entry: { ...draft2.entry, bindingIdentity: 'other-bind' } },
    { ...draft2, lastClock: at(1999) },
    { ...draft2, signatureSlots: { entry: { bytes: 'x' } } },
  ]) {
    assert.equal((await swap(talk, bad)).status, 'corrupt');
  }
  assert.deepEqual((await load(talk)).record, draft1);

  const makeUnsignedSlot = (draft) => {
    const entryHash = sha256Hex(canonicalize(draft.entry.unsigned));
    const domain = 'dacs-x-rfq-entry:v1:';
    return {
      domain,
      target: draft.entry.unsigned,
      bytes: Buffer.from(signedBytes(domain, entryHash)).toString(),
      approval: { entryHash },
      signer: draft.binding.seller,
    };
  };

  // Also reject when previous entry carries a signature slot or lacks metadata.
  const signedWorld = await world(t);
  const { talk: signedTalk } = await signedWorld.start();
  await signedTalk.create(initial());
  const withSlot = { ...draft1, signatureSlots: { entry: { ...makeUnsignedSlot(draft1), signature: Buffer.alloc(64, 3).toString('base64url') } } };
  assert.equal((await swap(signedTalk, withSlot)).status, 'written');
  assert.equal((await swap(signedTalk, { ...draft2, signatureSlots: {} })).status, 'corrupt');

  const legacyWorld = await world(t);
  const { talk: legacyTalk } = await legacyWorld.start();
  await legacyTalk.create(initial());
  const legacy = { ...draft1, entry: { identity: 'id-1', issuedAt: at(1000), unsigned: makeUnsigned('aa'.repeat(32), at(2000)) } };
  assert.equal((await swap(legacyTalk, legacy)).status, 'written');
  assert.equal((await swap(legacyTalk, draft2)).status, 'corrupt');

  // Condition (1): an exact unsigned reserved slot may be dropped with replacement.
  const unsignedSlotWorld = await world(t);
  const { talk: unsignedSlotTalk } = await unsignedSlotWorld.start();
  await unsignedSlotTalk.create(initial());
  const withUnsignedSlot = { ...draft1, signatureSlots: { entry: makeUnsignedSlot(draft1) } };
  assert.equal((await swap(unsignedSlotTalk, withUnsignedSlot)).status, 'written');
  assert.equal((await swap(unsignedSlotTalk, { ...draft2, signatureSlots: {} })).status, 'written');
  assert.deepEqual((await load((await unsignedSlotWorld.start()).talk)).record, { ...draft2, signatureSlots: {} });

  // Condition (1) & (4): a signed slot cannot be dropped and an unknown slot form is rejected at write.
  const signedSlotWorld = await world(t);
  const { talk: signedSlotTalk } = await signedSlotWorld.start();
  await signedSlotTalk.create(initial());
  const signedSlot = { ...makeUnsignedSlot(draft1), signature: Buffer.alloc(64, 3).toString('base64url') };
  assert.equal((await swap(signedSlotTalk, { ...draft1, signatureSlots: { entry: signedSlot } })).status, 'written');
  assert.equal((await swap(signedSlotTalk, { ...draft2, signatureSlots: {} })).status, 'corrupt');
  for (const badSlot of [
    { ...makeUnsignedSlot(draft1), signature: null },
    { ...makeUnsignedSlot(draft1), extra: true },
    null,
  ]) {
    const sw = await world(t);
    const { talk: st } = await sw.start();
    await st.create(initial());
    assert.equal((await swap(st, { ...draft1, signatureSlots: { entry: badSlot } })).status, 'corrupt');
  }
  for (const badValidShape of [
    { ...makeUnsignedSlot(draft1), signer: 'did:demos:agent:' + 'c'.repeat(64) },
    { ...makeUnsignedSlot(draft1), bytes: 'wrong' },
  ]) {
    const sw = await world(t);
    const { talk: st } = await sw.start();
    await st.create(initial());
    assert.equal((await swap(st, { ...draft1, signatureSlots: { entry: badValidShape } })).status, 'written');
    assert.equal((await swap(st, { ...draft2, signatureSlots: {} })).status, 'corrupt');
  }

  // Condition (1): dropping an unsigned slot without replacing the entry is refused.
  const dropOnlyWorld = await world(t);
  const { talk: dropOnlyTalk } = await dropOnlyWorld.start();
  await dropOnlyTalk.create(initial());
  const draft1Slot = { ...draft1, signatureSlots: { entry: makeUnsignedSlot(draft1) } };
  assert.equal((await swap(dropOnlyTalk, draft1Slot)).status, 'written');
  assert.equal((await swap(dropOnlyTalk, { ...draft1, revision: 2, signatureSlots: {} })).status, 'corrupt');

  // Condition (3): a clock going back below previous.lastClock refuses replacement.
  const backClockWorld = await world(t);
  const { talk: backClockTalk } = await backClockWorld.start();
  await backClockTalk.create(initial());
  assert.equal((await swap(backClockTalk, { ...draft1, lastClock: at(2500) })).status, 'written');
  assert.equal((await swap(backClockTalk, { ...draft2, lastClock: at(2499) })).status, 'corrupt');

  // Condition (4): sealedReply, closedAt, purchase, missing draft2 unsigned, and orphan secret checks.
  const approval = { generatedAt: at(1000), agreementHash: 'final' };
  const agreeSlot = { bytes: 'slot', domain: 'dacs-payee-bound-agreement:v1:', signer: base.binding.seller,
    target: approval, approval, signature: 'proof' };
  for (const [label, prev, next] of [
    ['sealedReply', { ...draft1, entry: { ...draft1.entry, buyerBox: 'in', sealedReply: 'out' },
      openings: { buyer: 'first', seller: 'second' }, secrets: { entrySecret: 'secret-one', talkKey: 'talk-part' } }, draft2],
    ['closedAt', { ...draft1, agreementApproval: approval, signatureSlots: { agreement: agreeSlot }, closedAt: at(1500) }, draft2],
    ['purchase', { ...draft1, agreementApproval: approval, signatureSlots: { agreement: agreeSlot }, closedAt: at(1500),
      purchase: { jobId, operationId: jobId, agreementHash: 'final' } }, draft2],
    ['entry without secret', { ...draft1, secrets: undefined }, draft2],
  ]) {
    const bw = await world(t);
    const { talk: bt } = await bw.start();
    await bt.create(initial());
    assert.equal((await swap(bt, prev)).status, 'written', label);
    assert.equal((await swap(bt, next)).status, 'corrupt', label);
  }
  const missingUnsignedWorld = await world(t);
  const { talk: mut } = await missingUnsignedWorld.start();
  await mut.create(initial());
  assert.equal((await swap(mut, draft1)).status, 'written');
  assert.equal((await swap(mut, { ...draft2, entry: { ...draft2.entry, unsigned: null } })).status, 'corrupt');

  // Consecutive entrySecret replacement after a crash before cleanup stays readable.
  const draft3 = {
    ...draft2,
    revision: 3,
    lastClock: at(3000),
    secrets: { entrySecret: 'secret-three' },
    entry: { identity: 'id-3', bindingIdentity: 'bind-1', requestExpiresAt: at(4000), issuedAt: at(3000), unsigned: makeUnsigned('cc'.repeat(32), at(4000)) },
  };
  for (const [afterTalk, expectThird] of [[false, false], [true, true]]) {
    const cw = await world(t);
    const { talk: ct } = await cw.start();
    await ct.create(initial());
    assert.equal((await swap(ct, draft1)).status, 'written');
    // Crash draft1 -> draft2 after talk.json (draft2) is written, before secrets.json cleanup.
    await interrupt(t, 'rename', 'secrets.json', false, () => swap(ct, draft2), 2);
    const afterFirst = await load((await cw.start()).talk);
    assert.equal(afterFirst.status, 'ok');
    assert.deepEqual(afterFirst.record, draft2);
    // Now replace draft2 -> draft3 and crash before or after talk.json.
    const { talk: ct2 } = await cw.start();
    await interrupt(t, 'rename', 'talk.json', afterTalk, () => swap(ct2, draft3), 1);
    const afterSecond = await load((await cw.start()).talk);
    assert.equal(afterSecond.status, 'ok');
    assert.deepEqual(afterSecond.record, expectThird ? draft3 : draft2);
  }
});

test('a retry may replace only private values outside the published revision', async (t) => {
  const { start } = await world(t);
  const { talk } = await start();
  await talk.create(initial());
  await interrupt(t, 'rename', 'talk.json', false, () => swap(talk, entry));
  const retry = { ...entry, secrets: { entrySecret: 'fresh', openingSecret: 'pair' } };
  const again = (await start()).talk;
  assert.equal((await swap(again, retry)).status, 'written');
  assert.deepEqual((await load(again)).record, retry);
  for (const name of ['entrySecret', 'openingSecret']) {
    const changed = { ...retry, revision: 2, secrets: { ...retry.secrets, [name]: 'different' } };
    assert.equal((await swap(again, changed)).status, 'corrupt');
  }
  const reply = { ...opened, secrets: { ...opened.secrets, openingSecret: 'pair' } };
  await interrupt(t, 'rename', 'talk.json', false, () => swap(again, reply));
  const restarted = (await start()).talk;
  assert.deepEqual((await load(restarted)).record, retry);
  const next = { ...reply, secrets: { ...reply.secrets, talkKey: 'replacement' } };
  assert.equal((await swap(restarted, next)).status, 'written');
  assert.deepEqual((await load((await start()).talk)).record, next);
  for (const change of [{ talkKey: 'different' }, { openingSecret: 'different' }, { entrySecret: 'fresh' }]) {
    const changed = { ...next, revision: 3, secrets: { ...next.secrets, ...change } };
    assert.equal((await swap(restarted, changed)).status, 'corrupt');
  }
});

test('restart finishes entry removal at the sealed revision', async (t) => {
  const { start, material } = await world(t);
  const { talk } = await start();
  await talk.create(initial());
  await swap(talk, entry);
  await interrupt(t, 'rename', 'talk.json', true, () => swap(talk, opened));
  const read = async () => JSON.parse(await fs.readFile(material, 'utf8')).body.secrets;
  assert.equal((await read()).entrySecret, entry.secrets.entrySecret);
  const failed = await interrupt(t, 'rename', 'secrets.json', false, async () => load((await start()).talk));
  assert.deepEqual(failed, { status: 'unavailable', reason: 'store' });
  assert.equal((await read()).entrySecret, entry.secrets.entrySecret);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await load((await start()).talk), { status: 'ok', record: opened });
    assert.deepEqual(await read(), opened.secrets);
  }
});

test('entry removal requires the buyer box, both openings, talk key and sealed reply', async (t) => {
  const { start } = await world(t);
  const { talk } = await start();
  await talk.create(initial());
  await swap(talk, entry);
  for (const [part, field] of [['entry', 'buyerBox'], ['entry', 'sealedReply'], ['openings', 'buyer'], ['openings', 'seller'], ['secrets', 'talkKey']]) {
    const candidate = structuredClone(opened);
    candidate[part][field] = {};
    assert.equal((await swap(talk, candidate)).status, 'corrupt');
    delete candidate[part][field];
    assert.equal((await swap(talk, candidate)).status, 'corrupt');
  }
  assert.deepEqual((await load(talk)).record, entry);
});

function draftOf(opening) {
  const unsigned = { ...opening };
  delete unsigned.signature;
  return { unsigned };
}

test('entry removal waits for both signatures, also when a saved record is loaded', async (t) => {
  const { start, file, material, integrity } = await world(t);
  const { talk } = await start();
  const { buyer, seller } = opened.openings;
  const kept = async () => JSON.parse(await fs.readFile(material, 'utf8')).body.secrets.entrySecret;
  await talk.create(initial());
  await swap(talk, entry);
  for (const openings of [{ buyer, seller: draftOf(seller) }, { buyer: draftOf(buyer), seller },
    { buyer, seller: draftOf(seller).unsigned }, { buyer: 'first', seller: 'second' }]) {
    assert.equal((await swap(talk, { ...opened, openings })).status, 'corrupt');
    assert.equal(await kept(), entry.secrets.entrySecret);
  }
  const waiting = { ...opened, openings: { buyer, seller: draftOf(seller) }, secrets: { ...entry.secrets, ...opened.secrets } };
  assert.equal((await swap(talk, waiting)).status, 'written');
  assert.deepEqual(await load((await start()).talk), { status: 'ok', record: waiting });

  // The same record without its reference to the entry secret.
  const text = await fs.readFile(file, 'utf8');
  const bytes = await fs.readFile(integrity);
  const mac = (kind, body) => createHmac('sha256', bytes).update('seller-talk:' + kind + ':v1:').update(canonicalize(body)).digest('hex');
  const record = { ...waiting, secrets: undefined, secretRef: mac('reference', { jobId, secrets: opened.secrets }) };
  const body = JSON.parse(canonicalize({ record, refs: Object.keys(opened.secrets) }));
  await fs.writeFile(file, canonicalize({ body, mac: mac('record', body) }));
  assert.equal((await load((await start()).talk)).status, 'corrupt');
  assert.equal(await kept(), entry.secrets.entrySecret);
  await fs.writeFile(file, text);

  assert.equal((await swap(talk, { ...opened, revision: 3 })).status, 'written');
  assert.equal(await kept(), undefined);
});

test('the seller opening draft gains its signature once and every other saved opening stays', async (t) => {
  const { start } = await world(t);
  const { talk } = await start();
  const { buyer, seller } = opened.openings;
  await talk.create(initial());
  const draft = { ...entry, openings: { buyer, seller: draftOf(seller) } };
  assert.equal((await swap(talk, draft)).status, 'written');
  const refuse = async (revision, list) => {
    for (const [label, openings] of list) assert.equal((await swap(talk, { ...entry, revision, openings })).status, 'corrupt', label);
  };
  await refuse(2, [
    ['another value', { buyer, seller: { ...seller, fresh: '7'.repeat(64) } }],
    ['another draft', { buyer, seller: { unsigned: { ...draftOf(seller).unsigned, fresh: '7'.repeat(64) } } }],
    ['no signature', { buyer, seller: draftOf(seller).unsigned }],
    ['an empty signature', { buyer, seller: { ...seller, signature: '' } }],
    ['a signature inside the draft', { buyer, seller: { unsigned: seller } }],
    ['no seller opening', { buyer }],
    ['another buyer opening', { buyer: { ...buyer, fresh: '7'.repeat(64) }, seller }],
    ['no buyer opening', { seller }],
  ]);
  assert.equal((await swap(talk, { ...entry, revision: 2, openings: { buyer, seller } })).status, 'written');
  await refuse(3, [
    ['a second signature', { buyer, seller: { ...seller, signature: { ...seller.signature, value: 'other' } } }],
    ['back to the draft', { buyer, seller: draftOf(seller) }],
  ]);

  const { talk: next } = await (await world(t)).start();
  await next.create(initial());
  assert.equal((await swap(next, { ...entry, openings: { buyer: draftOf(buyer) } })).status, 'written');
  assert.equal((await swap(next, { ...entry, revision: 2, openings: { buyer } })).status, 'corrupt');
});

test('the copied talk has a closed shape and private parts have their own fields', async (t) => {
  const { start, file } = await world(t);
  const { talk } = await start();
  const first = initial();
  for (const change of [
    { entry: { privateOpeningMaterial: 'local' } }, { entrySecret: 'local' }, { secretRef: 'local' },
    { binding: { ...first.binding, openingSecret: 'local' } }, { settings: { ...first.settings, privateKey: 'local' } },
    { secrets: { unknown: 'local' } }, { signatureSlots: { agreement: {} } },
    { reservation: undefined }, { lastClock: -1 }, { settingsRevision: '' }, { B: undefined }, { signatureSlots: undefined },
  ]) assert.equal((await talk.create({ ...first, ...change })).status, 'corrupt');
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
  assert.equal((await talk.create(first)).status, 'created');
  for (const change of [
    { openings: { privateOpening: 'local' } }, { evidence: [{ kind: 'receipt', secrets: 'local' }] },
    { staged: [{ bytes: 'box', observedAt: 1, talkKey: 'local' }] }, { submissions: { packet: { secrets: 'local' } } },
    { signatureSlots: { entry: { ...saved.signatureSlots.agreement, privatePart: 'local' } } },
    { firstSubmitted: { packet: 1 } },
  ]) assert.equal((await swap(talk, { ...entry, ...change })).status, 'corrupt');
  assert.deepEqual((await load(talk)).record, first);
});

test('each revision retains signing, closure, purchase and processed evidence', async (t) => {
  const { start } = await world(t);
  const { talk } = await start();
  await talk.create(initial());
  for (const record of [entry, opened, saved]) assert.equal((await swap(talk, record)).status, 'written');
  const next = { ...saved, revision: 4 };
  const slot = saved.signatureSlots.agreement;
  for (const change of [
    { signatureSlots: {}, agreementApproval: undefined, closedAt: undefined, purchase: undefined },
    { closedAt: saved.closedAt + 1 }, { closedAt: undefined, purchase: undefined }, { purchase: undefined },
    { purchase: { ...saved.purchase, operationId: other } }, { purchase: { ...saved.purchase, agreementHash: 'other' } },
    { agreementApproval: { ...saved.agreementApproval, generatedAt: 5 } },
    { entry: { ...opened.entry, sealedReply: 'other' } }, { entry: undefined }, { openings: {} },
    { highestAuthentic: 4 }, { highestProcessed: 3 }, { highestReserved: undefined },
    { processedMessages: [] }, { processedMessages: [{ sequence: 4, messageHash: 'another' }] },
    { staged: [] }, { staged: [{ ...saved.staged[0], observedAt: 1 }] }, { evidence: [] },
    { submissions: {} }, { submissions: { packet: 1 } }, { lastClock: 1 },
  ]) assert.equal((await swap(talk, { ...next, ...change })).status, 'corrupt', Object.keys(change).join(','));
  for (const field of Object.keys(slot)) {
    const agreement = { ...slot, [field]: field === 'target' || field === 'approval' ? { generatedAt: 5, agreementHash: 'other' } : 'other' };
    assert.equal((await swap(talk, { ...next, signatureSlots: { agreement } })).status, 'corrupt', field);
  }
  assert.deepEqual((await load((await start()).talk)).record, saved);
  const appended = { ...next, highestProcessed: 5, evidence: [...saved.evidence, { kind: 'receipt', verified: 'second' }],
    processedMessages: [...saved.processedMessages, { sequence: 5, messageHash: 'another' }] };
  assert.equal((await swap(talk, appended)).status, 'written');
});

const reservation = { ...opened, revision: 3, agreementApproval: saved.agreementApproval,
  signatureSlots: { agreement: { ...saved.signatureSlots.agreement, signature: undefined } } };

test('Agreement approval requires a revision change', async (t) => {
  const { start } = await world(t);
  const { talk } = await start();
  assert.equal((await talk.create({ ...reservation, revision: 0 })).status, 'corrupt');
  assert.deepEqual(await load(talk), { status: 'missing' });
});

async function openTalk(t) {
  const { start } = await world(t);
  const { talk } = await start();
  assert.equal((await talk.create(initial())).status, 'created');
  for (const step of [entry, opened]) assert.equal((await swap(talk, step)).status, 'written');
  return { start, talk };
}

for (const [cause, end] of [['stop', { stopped: true }], ['timeout', { terminalCause: 'timeout' }]]) {
  test(`a saved ${cause} bars a first Agreement reservation after restart`, async (t) => {
    const { start, talk } = await openTalk(t);
    const ended = { ...opened, revision: 3, ...end };
    assert.equal((await swap(talk, ended)).status, 'written');
    const { talk: resumed } = await start();
    assert.equal((await swap(resumed, { ...reservation, revision: 4, ...end })).status, 'corrupt');
    assert.deepEqual(await load(resumed), { status: 'ok', record: ended });
  });

  test(`the revision recording a ${cause} cannot reserve, close or transfer the deal`, async (t) => {
    const { talk } = await openTalk(t);
    const closed = { ...reservation, revision: 4, signatureSlots: saved.signatureSlots, closedAt: saved.closedAt };
    for (const next of [reservation, closed, { ...closed, revision: 5, purchase: saved.purchase }]) {
      assert.equal((await swap(talk, { ...next, ...end })).status, 'corrupt');
      assert.equal((await swap(talk, next)).status, 'written');
    }
  });

  test(`a signature returned after a ${cause} is retained as evidence`, async (t) => {
    const { start, talk } = await openTalk(t);
    for (const step of [reservation, { ...reservation, revision: 4, ...end }]) {
      assert.equal((await swap(talk, step)).status, 'written');
    }
    const evidence = { ...reservation, revision: 5, ...end, signatureSlots: saved.signatureSlots };
    assert.equal((await swap(talk, evidence)).status, 'written');
    const { talk: resumed } = await start();
    assert.equal((await swap(resumed, { ...evidence, revision: 6, closedAt: saved.closedAt })).status, 'corrupt');
    assert.deepEqual(await load(resumed), { status: 'ok', record: evidence });
  });
}

test('a contradiction or held abort bars closure and a stop saved after closure leaves the transfer open', async (t) => {
  const { signatureSlots, closedAt, purchase } = saved;
  const later = { contradictions: [{ code: 'number_conflict', proofs: [] }], heldAbort: { kind: 'turn' } };
  for (const [name, value] of Object.entries(later)) {
    const { talk } = await openTalk(t);
    assert.equal((await swap(talk, reservation)).status, 'written');
    const next = { ...reservation, revision: 4, signatureSlots, [name]: value };
    assert.equal((await swap(talk, { ...next, closedAt })).status, 'corrupt', name);
    assert.equal((await swap(talk, next)).status, 'written', name);
    assert.equal((await swap(talk, { ...next, revision: 5, closedAt })).status, 'corrupt', name);
  }
  const { talk } = await openTalk(t);
  const closed = { ...reservation, revision: 4, signatureSlots, closedAt };
  const stopped = { ...closed, ...later, revision: 5, stopped: true };
  for (const step of [reservation, closed]) assert.equal((await swap(talk, step)).status, 'written');
  assert.equal((await swap(talk, { ...stopped, purchase })).status, 'corrupt');
  assert.equal((await swap(talk, stopped)).status, 'written');
  assert.equal((await swap(talk, { ...stopped, revision: 6, terminalCause: 'stopped', purchase })).status, 'corrupt');
  assert.equal((await swap(talk, { ...stopped, revision: 6, purchase })).status, 'written');

  const { talk: open } = await openTalk(t);
  const early = { ...reservation, revision: 4, signatureSlots, stopped: true };
  for (const step of [reservation, early]) assert.equal((await swap(open, step)).status, 'written');
  for (const change of [{ closedAt, purchase }, { purchase }]) {
    assert.equal((await swap(open, { ...early, revision: 5, ...change })).status, 'corrupt');
  }
});

test('a reserved slot gains its signature once and an ended talk stays ended', async (t) => {
  const { start } = await world(t);
  const { talk } = await start();
  await talk.create(initial());
  await swap(talk, entry);
  await swap(talk, opened);
  assert.equal((await swap(talk, reservation)).status, 'written');
  const ended = { ...reservation, revision: 4, signatureSlots: saved.signatureSlots, terminalCause: 'late' };
  assert.equal((await swap(talk, ended)).status, 'written');
  for (const change of [{ terminalCause: undefined }, { terminalCause: 'other' }, { closedAt: saved.closedAt },
    { signatureSlots: reservation.signatureSlots }, { signatureSlots: {}, agreementApproval: undefined }]) {
    assert.equal((await swap(talk, { ...ended, revision: 5, ...change })).status, 'corrupt');
  }
  assert.deepEqual((await load((await start()).talk)).record, ended);
});

test('the job queue releases a failed writer using the Node 20 promise API', async t => {
  const { start } = await world(t);
  const { talk } = await start();
  if (Promise.withResolvers) t.mock.method(Promise, 'withResolvers', () => { throw new Error('unexpected API'); });
  const first = talk.withJob(jobId, () => { throw new Error('writer'); });
  const next = talk.withJob(jobId, () => 'next');
  await assert.rejects(first, /writer/);
  assert.equal(await next, 'next');
});

test('talk record encoding matches canonicalize({ body, mac }) byte-for-byte', async t => {
  const { start, file, integrity } = await world(t);
  const { talk } = await start();
  await talk.create(initial());
  const text = await fs.readFile(file, 'utf8');
  const key = await fs.readFile(integrity);
  const { body } = JSON.parse(text);
  const expectedMac = createHmac('sha256', key).update('seller-talk:record:v1:').update(canonicalize(body)).digest('hex');
  assert.equal(text, canonicalize({ body, mac: expectedMac }));
});
