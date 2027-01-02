import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ARTIFACT_SEPARATORS, canonicalize, contentHash, sha256Hex, signComponentArtifact } from '@kynesyslabs/dacs';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { createDevnetPurchasedReportProducer } from '../src/devnet-demo/deliverable.mjs';
import { deliverySweep } from '../src/devnet-demo/delivery-sweep.mjs';
import { fixtureListing } from './fixtures/listings.mjs';
import { anchorFixture, signSdkCreate } from './helpers/anchor-isolated-fixture.mjs';
import { seller } from './helpers/protocol-fixture.mjs';
import { provableEnds } from './helpers/transport-tries.mjs';

const jobId = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const held = { status: 'indeterminate', reason: 'the delivery write needs its original account number', noResend: true };
const address = `dacs4:deliverable:${jobId}`;

async function publication(artifactKind) {
  const listing = fixtureListing(seller);
  const listingRef = { listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash(listing) };
  const report = createDevnetPurchasedReportProducer({ producer: seller.claim, produce: () => 'TEST report' })({
    agreement: { jobId, listingRef }, listing, settlementId: 'TEST-settlement',
  });
  if (artifactKind === 'Deliverable') return { artifactKind, artifact: report, logicalAddress: address, deliveryBinding: {
    version: '1', profile: 'dacs-native-delivery-publication/v1', jobId, phase: 'deliver-storage-program', phaseIndex: 0,
    listing: listingRef, agreementHash: report.agreementHash, fulfilmentId: 'TEST-fulfilment',
    purchaseAmount: { currency: 'DEM', amount: '2.5' }, payloadHash: contentHash(report),
  } };
  const artifact = await signComponentArtifact({ evidenceVersion: '1', jobId, phase: 'deliver-storage-program', outcome: 'success',
    dacsSdkAuditSourceHash: 'a'.repeat(64), deliverableContentHash: contentHash(report),
    deliverableAnchor: { kind: 'storage-program', locator: address }, observedAt: 1800000000000,
  }, ARTIFACT_SEPARATORS.SettlementEvidence, { signer: seller.claim, algorithm: 'ed25519', sign: seller.signBytes });
  return { artifactKind, artifact, logicalAddress: `dacs4:evidence:${jobId}` };
}

for (const kind of ['Deliverable', 'SettlementEvidence']) {
  for (const [profile, used, expected] of [['ordinary', false, 7], ['ordinary', true, null], ['unreadable', true, null], ['two-sided', true, 8]]) {
    test(`${profile} paid ${kind} with number 7 ${used ? 'used' : 'free'}`, async t => {
      const dir = mkdtempSync(join(tmpdir(), 'delivery-number-')), path = join(dir, 'artifacts.sqlite');
      let journal = openDurableWalletJournal({ path, mode: 'create' }), now = 1800000000000;
      t.after(async () => { await journal.close(); rmSync(dir, { recursive: true, force: true }); });
      const input = await publication(kind), approvals = [], signatures = [], broadcasts = [];
      const session = { jobId, nativeEvidenceWork: { nativeReceipt: {} }, stage: 'native-payment-evidenced' };
      if (kind === 'SettlementEvidence') {
        const hash = 'b'.repeat(64);
        session.stage = 'delivery-ready';
        session.deliveryReady = { anchorReceipt: { transactionRef: { value: hash } } };
        const key = sha256Hex(canonicalize(['local-only', 'local-only', seller.claim, address]));
        await journal.put(`demo/artifact/${key}`, { stage: 'verified', input: { logicalAddress: address }, hash });
      }
      const saved = id => {
        assert.equal(id, jobId);
        if (profile === 'unreadable') throw new Error('unreadable saved order');
        return profile === 'two-sided';
      };
      let history = 0;
      async function open(sourceJournal) {
        const w = await anchorFixture({ journal, sourceJournal, artifactKinds: ['Deliverable', 'SettlementEvidence'], now: () => now });
        w.source.binding = async () => ({ disposition: 'pending' });
        w.controls.nonce = 6;
        const { over, use } = provableEnds(w, { identifyUsed: true });
        const reader = w.source.chainReader();
        w.source.chainReader = () => ({ findTransferAtNonce: (...args) => { history++; return reader.findTransferAtNonce(...args); } });
        w.controls.approval = ({ transaction }) => approvals.push(transaction.content.nonce);
        w.controls.request = async ({ transaction }) => {
          const signedTransaction = await signSdkCreate(transaction, { referenceBlock: 1 });
          const { hash, content: { nonce } } = signedTransaction;
          signatures.push(nonce);
          await journal.put('demo/wallet/lane', { stage: 'broadcast-started', hash, signedTransaction });
          await w.sourceJournal.put(`source/${hash}`, { stage: 'signed', hash, signedTransaction });
          broadcasts.push(nonce);
          return { success: false, error: { code: 'broadcast_rejected' } };
        };
        return { anchor: w.open(), over, use, source: w.sourceJournal };
      }
      let world = await open();
      const publish = () => world.anchor.publish({ ...input, authorize: () => true });
      const sweep = () => deliverySweep.run(session, () => false, async () => {
        const answer = await world.anchor.readRetained(input);
        if (deliverySweep.proven(answer, input.logicalAddress, contentHash(input.artifact))) await publish();
        return answer;
      }, saved);
      await publish();
      assert.deepEqual([approvals, signatures, broadcasts], [[7], [7], [7]]);
      approvals.length = signatures.length = broadcasts.length = 0;
      now += 600_000;
      if (used) world.use(7);
      await sweep();
      assert.deepEqual([approvals, signatures, broadcasts], [[], [], []], 'no replacement without the window proof');
      await world.over();
      const answer = await sweep();
      if (expected === null) {
        assert.deepEqual({ answer, approvals, signatures, broadcasts, history }, { answer: held, approvals: [], signatures: [], broadcasts: [], history: 0 });
        const expectedJournalId = journal.journalId;
        await journal.close();
        journal = openDurableWalletJournal({ path, mode: 'open', expectedJournalId });
        world = await open(world.source);
        world.use(7);
        await world.over();
        assert.deepEqual(await sweep(), held);
        assert.deepEqual([approvals, signatures, broadcasts, history], [[], [], [], 0]);
      } else {
        assert.equal(answer.status, 'rejected', answer.reason);
        await sweep();
        assert.deepEqual([approvals, signatures, broadcasts], [[expected], [expected], [expected]]);
        if (used) assert.ok(history > 0);
      }
    });
  }
}
