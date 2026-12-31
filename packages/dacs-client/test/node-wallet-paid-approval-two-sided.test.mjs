// The keystore buyer's read-only paid-write preview: the complete approval request and the content demosdk 4.0.17 finalizes, made from
// keyless source observations outside any effect pass; and its one-use approval, spent by one request inside the pass. Real keystore
// compositions over the scripted TP-1 node; no network.
import test from 'node:test';
import assert from 'node:assert/strict';

import { canonicalize } from '@kynesyslabs/dacs';
import { T0 } from './helpers/tp1-node-fixture.mjs';
import { agreementConfiguration, readableNode, SECOND_JOB } from './helpers/agreement-bridge-world.mjs';

import { buildCountingSigns, inPlainPass, keystoreDir, keystoreWorld } from './helpers/keystore-world.mjs';

const { createDemosSr2WalletBridge } = await import('../src/dacs/demos-sr2-wallet-bridge.mjs');

const { createDevnetAgreementWalletTransport, projectPaidWrite } = await import('../src/public/portal/embedded-wallet/sdk-provider.mjs');

const SENDER = '0xc6daef40e1d433c82885c850e5cd8fe321654d8625eac544aa49ca767c2f23be';
const PAYEE = '0x' + '2'.repeat(64);

const FEE = Object.freeze({ feeCeilingOs: '50000000000' });

/** The scripted node answers that the denomination fork is not active yet. */

/** A built keystore composition with its key signatures counted. */
async function previewWorld(t, input, file = keystoreDir(t).file()) {
  const w = await keystoreWorld(t, file, input);
  const counts = await buildCountingSigns(t, w);
  assert.equal(w.session.wallet.getPublicAccount().address, SENDER);
  return Object.assign(w, { counts });
}

/**
 * Nothing was signed, executed or recorded since `before`. Unless `readsAllowed`, the preview read nothing either: the node saw no state read and
 * only the admission check's one identity read for each of `admittedCalls` (a binding observation would add its own).
 */

// demosdk 4.0.35 websdk/demosclass.js:912 signs the fixture head for both transaction kinds.

// The approval request, in the provider's member order; the keystore preview adds its three members at the end of the content.

/** A built keystore composition with its key signatures and its host `approve` calls counted. */

/** Prepares `request` on `view` and authorizes its complete preview content. */

/** Key signatures (source authentication included), signatures inside the SDK's transaction sign, execute calls and broadcasts so far. */

/** The request `view` sends with `option` inside a plain effect pass whose fee ceiling is `passCeiling`. */

/** A non-keystore buyer whose approve callback records each request's method. */

/** Changes the network binding in the next source answer the wallet reads that carries one. */

/** createPaidApproval over stand-in reads and a stand-in planner whose approval content is `content` and the observed binding; `send` stands for the wallet provider. */

/** Every leaf path of a JSON value. */

/** A copy of `value` whose leaf at `path` holds another valid value of its type; a decimal amount becomes smaller. */

/** The scripted node reports this network fee from now on. */

/** [key calls inside the SDK's sign, effects, broadcasts]. */

/**
 * A keystore wallet that has paid once in the bare-hash form, on a node that takes the chain-bound form since: every fresh read sees the
 * new form, and the SDK's cached answer still selects the old one. `bridge(hooks)` anchors CREATEs with approved permits; `hooks.permit`
 * is what the host hands the bridge in place of a permit, and `hooks.refused` runs after the wallet's answer.
 */

for (const limit of ['1', FEE.feeCeilingOs]) test('one approved buyer record CREATE is bound to the exact order, paid view and journal at limit ' + limit, async t => {
  const { contentHash, partyVetCompositeAddress } = await import('@kynesyslabs/dacs');
  const { buyerRecordClaim, BUYER_RECORD_KIND } = await import('../src/wallet/buyer-record-create.mjs');
  const { createPathOf } = await import('../src/dacs/demos-sr2-wallet-bridge.mjs');
  const { TP1_DELIVERY_SOURCE_OPTIONS } = await import('@kynesyslabs/dacs-client/wallet/devnet-delivery-transport');
  const { DEVNET_DELIVERY_POLICY, DEVNET_SETTLEMENT_POLICY } = await import('@kynesyslabs/dacs-client/node-wallet');
  const w = await previewWorld(t, { approve: async () => true, deliverySource: { ...TP1_DELIVERY_SOURCE_OPTIONS,
    settlementPublication: { policy: DEVNET_SETTLEMENT_POLICY, artifactKind: 'SettlementEvidence', phase: 'pay-dem', phaseIndex: 2, railId: 'demos-native:DEM' },
    deliveryPublication: { policy: DEVNET_DELIVERY_POLICY, artifactKind: 'Deliverable', phase: 'deliver-storage-program', phaseIndex: 3 } } });
  readableNode(w.node, w.session.transport.pins.chainIdentity);
  const writer = 'did:demos:agent:' + SENDER.slice(2), seller = 'did:demos:agent:' + PAYEE.slice(2);
  const jobId = SECOND_JOB, logicalAddress = partyVetCompositeAddress(jobId, seller);
  const order = { terms: { buyer: { wallet: SENDER }, seller: { claim: seller }, protocol: { partyCheck: 'two-sided', jobId } } };
  const make = async generatedAt => {
    const body = { recordVersion: '1', jobId, evaluatedParty: seller, generatedAt, bundleHash: 'a'.repeat(64),
      requirementHash: 'b'.repeat(64), overallDecision: 'pass', freshness: [], supplementary: [], dealSpecific: [] };
    const hex = await w.counts.signHex('dacs-composite:v1:' + contentHash(body));
    return { ...body, signature: { algorithm: 'ed25519', signer: writer, value: Buffer.from(hex.slice(2), 'hex').toString('base64url') } };
  };
  const artifact = await make(T0), input = { writer, logicalAddress, artifactKind: 'CompositeVerificationRecord', artifact };
  let checks = 0, approvals = 0, walletApproval, browserApproval;
  const guard = () => { checks++; };
  const claim = () => buyerRecordClaim(order, artifact, guard, limit);
  const bridge = createDemosSr2WalletBridge({
    ...agreementConfiguration(w),
    obtainPaidWritePermit: async (request, members) => {
      assert.equal(request.params[0].kind, BUYER_RECORD_KIND);
      assert.equal(members.feeCeilingOs, limit);
      await assert.rejects(w.session.wallet.preparePaidWrite(request, { feeCeilingOs: limit }));
      const preview = await members.preparePaidWrite(request, { feeCeilingOs: limit });
      walletApproval = preview.content;
      const relayOrigin = 'https://node-wallet.invalid';
      const transactionTransport = createDevnetAgreementWalletTransport(w.session.transport.profile(relayOrigin), { relayOrigin });
      browserApproval = (await projectPaidWrite({
        request, transaction: request.params[0], address: SENDER, chainNonce: 1, transactionTransport, relayOrigin,
        binding: await w.session.transport.observeBinding(), fee: { networkFee: 1, rpcFee: 0 }, postFork: true,
        checkBuyerRecord: content => canonicalize(content.data[1].data) === canonicalize(artifact),
      })).callback;
      approvals++;
      return members.authorizePaidWrite(preview.prepared, preview.content);
    },
    walletFactory: options => {
      const wallet = w.session.walletFactory(options);
      return { ...wallet, request: (...args) => inPlainPass(w, () => wallet.request(...args), limit) };
    },
  });
  const issue = (raw, approval, ceiling = limit) => createPathOf(bridge).anchor(raw, approval, ceiling);
  assert.equal(bridge.wallet.getWriteProfile().transactionKinds.includes(BUYER_RECORD_KIND), false);
  await assert.rejects(bridge.anchor(input, FEE.feeCeilingOs));
  await assert.rejects(issue(input, guard));
  await assert.rejects(issue(input, claim(), '2'));
  await assert.rejects(issue({ ...input, artifact: await make(T0 + 1) }, claim()));
  await assert.rejects(issue({ ...input, artifactKind: 'Agreement' }, claim()));
  await assert.rejects(issue({ ...input, logicalAddress: partyVetCompositeAddress(jobId, writer) }, claim()));
  await assert.rejects(issue({ ...input, writer: seller }, claim()));
  for (const patch of [{ buyer: { wallet: PAYEE } }, { seller: { claim: writer } }, { protocol: { partyCheck: 'two-sided', jobId: jobId + 'x' } }]) {
    assert.throws(() => buyerRecordClaim({ terms: { ...order.terms, ...patch } }, artifact, guard, limit));
  }
  assert.equal(approvals, 0);
  assert.equal(w.counts.inSign, 0);
  await assert.rejects(issue(input, buyerRecordClaim(order, artifact, () => { throw Error('guard stopped'); }, limit)), /guard stopped/);
  assert.equal(w.counts.inSign, 0);
  const once = claim();
  const result = await issue(input, once);
  if (limit === '1') {
    assert.equal(result.status, 'rejected', result.code);
    assert.equal(result.code, 'write-fee-cap');
    assert.equal(w.counts.inSign, 0);
    return;
  }
  assert.equal(result.status, 'native-read-visible', result.code);
  assert.equal(result.receipt.logicalAddress, logicalAddress);
  assert.equal(result.receipt.writer, writer);
  await assert.rejects(issue(input, once));
  await issue(input, claim());
  assert.equal(approvals, 1);
  assert.equal(w.counts.inSign, 1);
  assert.ok(checks >= 2);
  assert.equal(bridge.wallet.getWriteProfile().transactionKinds.includes(BUYER_RECORD_KIND), false);
  for (const [name, approval] of [['wallet', walletApproval], ['browser', browserApproval]]) {
    await t.test(name + ' asks only to store the record of your check of the seller', () => {
      assert.equal(approval.content.kind, 'devnet-buyer-composite-storage-create');
      assert.equal(approval.content.artifactKind, 'CompositeVerificationRecord');
      assert.match(approval.purpose, /record of your check of the seller/);
      assert.doesNotMatch([approval.purpose, approval.content.action, approval.content.debit.note].join(' '), /payment|price|amount|order/i);
      assert.equal(approval.content.debit.sellerAmountDem, '0');
      assert.ok(approval.purpose.includes('Total debit ' + approval.content.debit.totalDem + ' DEM'));
    });
  }
});
