// One process of a purchase whose buyer's host is killed and started again (composed-recovery-world.mjs says what is a stand-in).
// `seller` holds the chain and the kit's seller host: it sends what a buyer needs to reach them, answers one message with what the
// chain and the seller counted, and ends. `buyer SPEC` is the buyer's host over the files in `directory`: with `first` it starts the
// purchase, otherwise it goes on from the saved purchase alone. It stops itself with SIGKILL at `killAt`, or ends once the purchase is
// delivered, and writes how it ended and which signatures it asked for to `result`. `agreement-sent` and `payment-sent` are the moments
// the chain holds the transaction and the host has not read the answer; `payment-settled` is the first recheck that found the payment.
import { readFileSync, writeFileSync } from 'node:fs';
import { mock } from 'node:test';
import { buyerWorld, composedWorld, walletSign } from './composed-recovery-world.mjs';
import { payThroughService } from './handed-out-payment.mjs';

const [role, specFile] = process.argv.slice(2);
const RECHECKS = 4;
const cleanups = [];
const t = { mock, after: (cleanup) => { cleanups.push(cleanup); } };
const clean = async () => { for (const cleanup of cleanups) await cleanup(); };

async function sellerSide() {
  const world = await composedWorld(t, { commitOnSignature: false });
  // The one buyer of this seller prepares its purchase in another process.
  world.jobs = { has: () => true };
  process.once('message', async () => {
    const created = (writer, artifactKind) => world.chain.creates({ writer, artifactKind }).length;
    process.send({ agreements: created(world.buyer, 'Agreement'), commitments: created(world.seller, 'FinalityCommitmentRecord'), transfers: world.chain.transfers(world.buyer.address, world.payee).length,
      deliverables: created(world.seller, 'Deliverable'), evidence: created(world.seller, 'SettlementEvidence'), evidenceSignatures: world.counts.sellerEvidenceSignatures });
    await clean();
    process.disconnect();
  });
  process.send(world.remote());
}

async function buyerSide({ remote, directory, result, killAt, first }) {
  const asked = { begin: 0, delegation: 0, presentation: 0, agreement: 0, approval: 0 };
  const sign = (name, message) => { asked[name]++; return walletSign(message); };
  const ended = (more) => writeFileSync(result, JSON.stringify({ at: killAt, ...more,
    signatures: { ...asked, agreementCreate: world.counts.buyerAgreementSignatures, transfer: world.counts.buyerTransferSignatures } }));
  const reached = (step) => {
    if (step !== killAt) return;
    ended();
    process.kill(process.pid, 'SIGKILL');
  };
  const answered = (body) => {
    const call = body === undefined ? null : JSON.parse(body).params[0];
    if (call?.extra === 'broadcastTx') reached(call.data.response.data.transaction.content.type === 'native' ? 'payment-sent' : 'agreement-sent');
  };
  const world = await buyerWorld(t, { remote, directory, commitOnSignature: false, answered });
  const purchase = await world.purchase('TEST-killed-buyer'), protocol = world.protocol(), service = world.service(), { address } = world.buyer;
  const request = { operationId: purchase.id, token: purchase.token() }, stage = () => purchase.get().state.protocol.stage;
  // A purchase whose payment record is still being written has saved when to ask again; the clock goes there first.
  const until = async (done) => {
    for (let i = 0; i < RECHECKS && !done(); i++) {
      const due = purchase.get().state.protocol.deliveredPending?.retryAt;
      if (due > world.clock()) world.advance(due - world.clock());
      await service.protocolRecheck(request);
      if (purchase.get().status === 'settled_verified') reached('payment-settled');
    }
  };
  if (first) {
    const begin = await protocol.sessionBeginRequest(purchase.get(), address);
    await protocol.sessionBeginAccept(purchase.get(), sign('begin', begin.message));
    const { delegation } = await protocol.identityRequest(purchase.get(), address);
    const { message } = await protocol.agreementDelegation(purchase.get(), sign('delegation', delegation.message));
    const presentation = sign('presentation', message);
    await protocol.sessionIdentityAccept(purchase.get(), presentation);
    await protocol.sessionContextAccept(purchase.get());
    await protocol.planRequest(purchase.get(), presentation);
    const { agreementMessage } = await protocol.signRequest(purchase.get());
    await protocol.submitAgreement(purchase.get(), { agreementSignature: sign('agreement', agreementMessage) });
  }
  // As its page does: what a purchase hands out is paid, so a payment on its way must not be handed out again. The recheck finds it in
  // the wallet's journal.
  const handOut = async () => {
    if (world.coordinates().get(purchase.id)) return service.prepareHandoff(request);
    await until(() => stage() === 'seller-committed');
    const challenge = await service.issueApprovalChallenge({ ...request, address });
    const signature = `0x${Buffer.from(sign('approval', challenge.message), 'base64url').toString('hex')}`;
    return service.approve({ ...request, challengeId: challenge.challengeId, signature });
  };
  if (purchase.get().status !== 'settled_verified' && (await handOut()).payload) {
    await service.reportWalletResult({ ...request, txHash: await payThroughService(t, { world, purchase, link: request }) });
  }
  await until(() => stage() === 'delivered');
  ended({ status: purchase.get().status, stage: stage() });
  await clean();
}

await (role === 'seller' ? sellerSide() : buyerSide(JSON.parse(readFileSync(specFile, 'utf8'))));
