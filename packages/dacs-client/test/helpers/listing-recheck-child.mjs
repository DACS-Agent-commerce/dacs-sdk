import assert from 'node:assert/strict';
import { join } from 'node:path';

await import('../../../../test/wire/privateProfile.mjs');
const { buyer } = await import('../../../dacs-seller/test/helpers/protocol-fixture.mjs');
await import('./wire-client-fixture.mjs');
const { installRetainedReadbackStandIns } = await import('./retained-native-readback-stand-ins.mjs');

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld, NOW } = await import('./retained-native-lane-world-two-sided.mjs');
const { listingOnNode, storedListingOnNode } = await import('./listing-on-node.mjs');
const { contentHash: hashOf } = await import('@kynesyslabs/dacs');
const { timedLane } = await import('./two-sided-order.mjs');
const { openDurableWalletJournal } = await import('../../src/wallet/durable-journal.mjs');

async function run({ existing, saved, step, value, signer, changed, otherOwner, expectDetail, approval }) {
  if (!saved) openDurableWalletJournal({ path: join(existing.directory, 'journal.sqlite'), mode: 'create' }).close();
  if (!saved) {
    assert.equal(existing.wallet.address, buyer.address);
    existing.wallet.signHex = message => '0x' + buyer.signBytes(Buffer.from(message)).toString('hex');
  }
  // Only a two-sided order waits when the signature of its Listing cannot be read; an ordinary one ends, as in phase 0.
  const w = await timedLane(await retainedLaneWorld({ after() {} }, standIns, { existing, fileBacked: true }));
  if (!saved) {
    const { listing, changedListing, contentHash } = listingOnNode(w.seller, NOW);
    const { operationId } = await w.seedCommitted(['TEST', 'listing'].join('-'));
    const { terms } = w.operation({ operationId });
    terms.listing.contentHash = contentHash;
    w.db.prepare('UPDATE operations SET terms = ?, terms_hash = ? WHERE id = ?').run(JSON.stringify(terms), hashOf(terms), operationId);
    return { operationId, listing, changedListing, owner: w.seller.address, agreements: [...standIns.agreements], commitments: [...standIns.commitments] };
  }

  const { operationId, listing, owner } = saved;
  standIns.agreements = new Map(saved.agreements);
  standIns.commitments = new Map(saved.commitments);
  w.chainNonce = 1;
  const { node, stored, verify, contentHash } = storedListingOnNode(listing, owner, NOW);
  w.verifier.verify = verify;
  const request = { operationId, token: w.ops.handoffTokenFor(operationId) };
  const ask = () => w.service.issueApprovalChallenge({ ...request, address: existing.wallet.address });
  if (step === 'approve') {
    // The approval is committed before the first handoff read.
    w.verifier.verify = () => {
      assert.equal(w.operation(saved).status, 'approved');
      assert.equal(w.coordinates.get(operationId), null);
      assert.equal(w.sends(), 0);
      return stop({});
    };
    await w.service.approve({ ...request, ...approval });
    assert.fail('expected a handoff read');
  }
  const held = value !== undefined || signer !== undefined;
  const ended = Boolean(changed || otherOwner);
  const waits = held && !ended;
  if (held || ended) {
    const base = changed ? saved.changedListing : listing;
    const signature = { ...base.signature, ...(value !== undefined && { value }), ...(signer !== undefined && { signer }) };
    node.answer = stored({ data: { ...base, signature }, ...(otherOwner && { owner: otherOwner }) });
    const first = await verify({ listingId: listing.listingId, version: 1, seller: listing.seller.identity.presentedBy });
    assert.equal(first.contentHash === contentHash, !changed);
    assert.equal(first.transactable, false);
    assert.equal(first.standardReaderReason, undefined);
    if (expectDetail) assert.equal(first.checks.find((check) => check.name === 'standard-reader-verified')?.detail, expectDetail);
  }
  const reads = node.reads;
  let result = {};
  if (step === 'ask') {
    if (waits) await assert.rejects(ask(), { code: 'listing_recheck_unavailable' });
    else if (ended) await assert.rejects(ask(), { code: 'terms_changed' });
    else result = await ask();
  } else {
    const reply = approval ? await w.service.approve({ ...request, ...approval }) : await w.service.prepareHandoff(request);
    if (waits) assert.deepEqual([reply.refused, reply.payload], ['listing_recheck_unavailable', null]);
    else if (ended) assert.deepEqual([reply.operation.status, reply.payload], ['terms_changed', null]);
    else if (step === 'readback') assert.equal(reply.payload, null);
    else assert.ok(reply.payload);
  }
  const waiting = step === 'ask';
  const handed = !waiting && !waits && !ended;
  const counts = w.db.prepare('SELECT (SELECT count(*) FROM challenges) AS challenges, (SELECT count(*) FROM approvals) AS approvals').get();
  assert.equal(w.operation(saved).status, ended ? 'terms_changed' : waiting ? 'awaiting_approval' : handed ? 'payment_handoff' : 'approved');
  assert.deepEqual([counts.challenges, counts.approvals], [waiting && (waits || ended) ? 0 : 1, waiting ? 0 : 1]);
  assert.equal(w.coordinates.get(operationId) !== null, handed);
  assert.equal(w.ops.history(operationId).filter((event) => event.type === 'payment_handoff').length, Number(handed));
  assert.equal(w.sends(), 0);
  if (waits) assert.equal(node.reads - reads, 3);
  if (ended) assert.equal(node.reads - reads, 1);
  return result;
}

function stop(result) {
  process.send(result, () => process.kill(process.pid, 'SIGKILL'));
  return new Promise(() => {});
}

process.once('message', async (input) => stop(await run(input)));
