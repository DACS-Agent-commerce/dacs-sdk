import assert from 'node:assert/strict';
import test from 'node:test';
import { lostDeployment } from './helpers/lost-write-release-world.mjs';
import { JOBS, T0, openSignLineWorld, sellerFiles, writeKind } from './helpers/open-sign-line-world.mjs';
import { losingNode } from './helpers/lost-write-node.mjs';
import { replyTo } from './helpers/seller-node-wallet-world.mjs';
import { isDeadRefusedCreate } from '../src/dacs/native-dem-delivery-consumer.mjs';
import { keptVetCleanupReads, vetCleanupReader } from '../src/devnet-demo/vet-cleanup-read.mjs';
import { isReleasedRow } from '../src/devnet-demo/wallet-lane-hold.mjs';
import { privateModule } from './helpers/private-module.mjs';

test('a seller Vet closed across restart needs its own signed history and full transport proof on readback', { timeout: 300_000 }, async t => {
  const files = sellerFiles(t);
  let at = T0;
  const start = open => openSignLineWorld(t, files, { open, now: () => at, deployment: lostDeployment(t), script: node => lostDeployment(t, node) });
  const first = await start(false);
  replyTo(first.node, 'confirmTx', () => { throw new Error('TEST no reply'); });
  assert.equal((await writeKind(first, 'sellerVet')).status, 'indeterminate');
  const [signed] = first.node.confirms;
  const { sellerVet, buyerVet } = await first.records(JOBS[0]);
  const query = { logicalAddress: sellerVet.logicalAddress, artifactKind: sellerVet.artifactKind, fresh: true };
  const read = ({ node, world }) => {
    node.reply = null;
    losingNode({ node }, { next: 'lands', unsent: signed.hash });
    const anchor = world.port.artifactAnchor;
    return vetCleanupReader(anchor, jobId => ({ jobId, state: 'compensating', seller: anchor.writer,
      vetAddresses: { seller: sellerVet.logicalAddress, buyer: buyerVet.logicalAddress } })).readRetained(query);
  };
  at += 600_000;
  first.node.head = 12;
  assert.equal(isDeadRefusedCreate(await read(first)), false);
  await first.stop();
  at += 600_000;
  const next = await start(true);
  next.node.head = 28;
  const answer = await read(next);
  const reads = keptVetCleanupReads(next.world.port.artifactAnchor);
  const { sourceRows, walletRows } = await reads.snapshot();
  const intent = walletRows.find(([key]) => key === reads.keyFor(query.logicalAddress))[1];
  const closed = sourceRows.find(([key]) => key === 'devnet/native-transfer/' + signed.hash)[1];
  const states = sourceRows.filter(([key]) => key.startsWith('eb/')).map(([, row]) => row.state);
  assert.equal(isReleasedRow(closed), true, answer.reason);
  assert.equal(isDeadRefusedCreate(answer), true, JSON.stringify([intent.stage, states, answer.reason]));
  assert.deepEqual([next.node.confirms, next.node.broadcasts], [[signed], []]);

  // Read only detached snapshots. Neither half of the proof suffices on its own.
  const { soleRefusedCreate } = await privateModule(new URL('../src/devnet-demo/vet-cleanup-read.mjs', import.meta.url), ['soleRefusedCreate']);
  const check = rows => soleRefusedCreate({ ...reads, snapshot: async () => ({ sourceRows: rows, walletRows }) }, query.logicalAddress, signed);
  assert.equal(await check(sourceRows), true);
  assert.equal(await check(sourceRows.filter(([, row]) => row !== closed)), false);
  assert.equal(await check(sourceRows.filter(([key]) => !key.startsWith('eb/'))), false);
  assert.equal(intent.stage, 'unsigned');
  assert.equal(await check(sourceRows.filter(([, row]) => row.state !== 'confirm-unknown')), false);
  assert.equal(await check(sourceRows.map(([key, row]) => [key, row === closed ? { ...row, failure: { unsent: true } } : row])), false);
});
