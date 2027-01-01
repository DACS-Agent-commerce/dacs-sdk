import assert from 'node:assert/strict';
import * as core from '@kynesyslabs/dacs';
import { bindCommitmentWindow } from '../../src/devnet-demo/commitment-window.mjs';
import { agreementCreateProjection as projection } from './agreement-create-projection.mjs';
import { INACTIVE_FORK_NETWORK_INFO } from './network-info.mjs';
import { JOB, NOW, seller } from './protocol-fixture.mjs';
import { provableEnds } from './transport-tries.mjs';
import { anchorFixture } from './anchor-isolated-fixture.mjs';
import { commitmentFixture as createCommitmentFixture } from './commitment-fixture.mjs';

const earlyInput = agreement => ({ jobId: agreement.jobId, agreement, signedProjection: projection(agreement) });

export async function refusedEarlyCommitment(t, vetMode, recoveryProfile) {
  let now = () => NOW;
  const publisher = await anchorFixture({ now: () => now(), signRpc: async () => 'TEST rpc authentication' });
  const f = await createCommitmentFixture(t, {
    early: true,
    vetMode,
    publisher: publisher.open(),
    recoveryProfile,
  });
  now = f.config.now;
  const { agent, agreement } = await f.prepare();
  const resends = [];
  const agreements = new Map([[JOB, { agreementHash: core.contentHash(agreement), agreement }]]);
  bindCommitmentWindow(publisher.journal, jobId => agreements.get(jobId), f.config.now);
  const { readRpc } = publisher.source;
  publisher.source.readRpc = async (path, body, ...rest) => (
    body?.params?.[0]?.message === 'getNetworkInfo'
      ? { result: 200, response: INACTIVE_FORK_NETWORK_INFO, require_reply: false, extra: null }
      : readRpc(path, body, ...rest)
  );
  const signCreate = request => {
    const signed = structuredClone(request.transaction);
    signed.content.reference_block = 1;
    signed.hash = core.sha256Hex(JSON.stringify(signed.content));
    signed.signature = { type: 'ed25519', data: '0x' + seller.signBytes(Buffer.from(signed.hash)).toString('hex') };
    return signed;
  };
  let refusedHash;
  let refusedNonce;
  publisher.source.observeBinding = async () => publisher.source.transportBinding;
  publisher.source.recoverStorageWrite = async ({ signedTransaction }) => { resends.push(signedTransaction.hash); };
  publisher.source.binding = async ({ hash }) => ({ disposition: hash === refusedHash ? 'pending' : 'included' });
  const { use, over } = provableEnds(publisher);
  publisher.controls.request = async request => {
    const signed = signCreate(request);
    refusedHash = signed.hash;
    refusedNonce = signed.content.nonce;
    await publisher.journal.put('demo/wallet/lane', { stage: 'broadcast-started', hash: signed.hash, signedTransaction: signed });
    await publisher.sourceJournal.put(`source/${signed.hash}`, { stage: 'signed', hash: signed.hash, signedTransaction: signed });
    return { success: false, error: { code: 'broadcast_rejected' } };
  };
  await assert.rejects(agent.commitOnSignature(earlyInput(agreement)), { code: 'commitment_failed' });
  assert.equal(publisher.captured.length, 1);
  assert.equal(agent.retainsCommitmentWork(JOB), true);
  agent.close();

  return {
    publisher,
    f,
    resends,
    agreement,
    use,
    over,
    refusedHash: () => refusedHash,
    refusedNonce: () => refusedNonce,
  };
}
